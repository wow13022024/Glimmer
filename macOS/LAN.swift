import Foundation
import Darwin
import Security
import CryptoKit
import LocalAuthentication

// Limit sharing to one active Ethernet/Wi-Fi address and its directly attached subnet.
struct LANHost: Equatable {
    let ip: String
    let mask: String
    let interface: String

    private static func number(_ address: String) -> UInt32? {
        var a = in_addr()
        guard !address.utf8.contains(0), inet_pton(AF_INET, address, &a) == 1 else { return nil }
        return UInt32(bigEndian: a.s_addr)
    }

    private static func isPrivate(_ a: UInt32) -> Bool {
        a >> 24 == 10 || a >> 20 == 0xac1 || a >> 16 == 0xc0a8
    }

    func accepts(_ peer: String) -> Bool {
        guard let a = Self.number(ip), let b = Self.number(peer), let m = Self.number(mask),
              m != 0, (~m & (~m &+ 1)) == 0, a & m == b & m else { return false }
        #if DEBUG
        if interface == "lo0", ip == "127.0.0.1" { return b == a }
        #endif
        return Self.isPrivate(a) && Self.isPrivate(b) && (~m) <= 0xffffff && b & ~m != 0 && b & ~m != ~m
    }

    // A client can reach our LAN address through another adapter on this Mac.
    // Normalize only the device count, after checking the actual peer address.
    func deviceAddress(_ peer:in_addr_t)->in_addr_t {
        let own=inet_addr(ip)
        guard peer != own else{return own}
        var list:UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list)==0 else{return peer}
        defer {freeifaddrs(list)}
        var cursor=list
        while let entry=cursor?.pointee {
            cursor=entry.ifa_next
            guard let addr=entry.ifa_addr,addr.pointee.sa_family==AF_INET else{continue}
            let ip=addr.withMemoryRebound(to:sockaddr_in.self,capacity:1){$0.pointee.sin_addr.s_addr}
            if ip==peer {return own}
        }
        return peer
    }

    static func current() -> LANHost? {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0 else { return nil }
        defer { freeifaddrs(list) }
        var cursor = list
        while let entry = cursor?.pointee {
            cursor = entry.ifa_next
            let name = String(cString: entry.ifa_name)
            guard name.hasPrefix("en"), Int(name.dropFirst(2)) != nil,
                  entry.ifa_flags & UInt32(IFF_UP | IFF_RUNNING) == UInt32(IFF_UP | IFF_RUNNING),
                  let addr = entry.ifa_addr, addr.pointee.sa_family == AF_INET,
                  let mask = entry.ifa_netmask else { continue }
            func address(_ ptr: UnsafeMutablePointer<sockaddr>) -> String {
                var text = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                var ip = ptr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                inet_ntop(AF_INET, &ip, &text, socklen_t(text.count))
                return String(cString: text)
            }
            let host = LANHost(ip: address(addr), mask: address(mask), interface: name)
            if host.accepts(host.ip) { return host }
        }
        return nil
    }

    var available: Bool {
        #if DEBUG
        if interface == "lo0" { return ip == "127.0.0.1" }
        #endif
        return LANHost.current() == self
    }

    var firstPort:Int {
        #if DEBUG
        if interface=="lo0" {return 11500}
        #endif
        return 11434
    }

    func suggestedPort(one:Bool,excluding:Int)->Int {
        let port=firstPort+(one ? 1:0)
        return port==excluding ? port+1:port
    }
}

struct LANAccess {
    static let alias = "Glimmer One"
    let url: String
    let verifier: LANVerifier
    let model: String
}

enum ShareError: LocalizedError {
    case network, listener, secret, keychain, missing, portBusy(Int)
    var errorDescription: String? {
        switch self {
        case .network: return "未找到可用的局域网，请连接 Wi-Fi 或以太网。"
        case .portBusy(let port): return "共享端口 \(port) 被占用，请释放后重试。"
        case .listener: return "无法开启共享，请检查本地网络权限和可用端口。"
        case .secret: return "生成访问密钥失败，请重试。"
        case .keychain: return "无法访问共享密钥，请检查钥匙串权限。"
        case .missing: return "未找到共享密钥，请检查钥匙串或重置密钥。"
        }
    }
}

// Only this verifier, never the bearer token, is needed to accept a request.
struct LANVerifier: Equatable {
    let digest: Data
    init(_ key: String) {
        digest = Data(SHA256.hash(data: Data(key.utf8)))
    }
    init?(stored: Data) {
        guard stored.count == SHA256.byteCount else {return nil}
        digest = stored
    }
    func accepts(_ token: Substring) -> Bool {
        guard token.utf8.count == 64 else {return false}
        let actual = SHA256.hash(data: Data(token.utf8))
        return zip(actual,digest).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }
}

actor LANKeyStore {
    private var sessionKey: String?
    private let one:Bool
    private var label:String {one ? "Glimmer One · 网络共享" : "Glimmer · 网络共享"}
    #if DEBUG
    private var testKey: Data?
    private var testVerifier: Data?
    private(set) var secretReads = 0
    private let failReset: Bool
    init(one:Bool=false, legacyKey: Data? = nil, failReset: Bool = false) {
        self.one=one
        testKey = legacyKey
        self.failReset = failReset
    }
    #else
    init(one:Bool=false) {self.one=one}
    #endif

    // The Keychain service identifies the existing credential independently of the app bundle ID.
    private var item: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: one ? "local.mooebing.glimmer.one.network-sharing" : "local.weiguang.Halo.network-sharing",
         kSecAttrAccount as String: "api-key"]
    }

    // The verifier is a non-secret attribute on the same item as the 256-bit random
    // key. Updating or deleting the item cannot leave a stale verifier in preferences.
    func verifier(allowCreation: Bool, authorize: Bool = false) throws -> LANVerifier? {
        let stored: Data?
        #if DEBUG
        let missing = testKey == nil
        stored = testVerifier
        #else
        var query = item
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        let context = LAContext()
        context.interactionNotAllowed = true
        query[kSecUseAuthenticationContext as String] = context
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        let missing = status == errSecItemNotFound
        guard missing || status == errSecSuccess else { throw ShareError.keychain }
        stored = (result as? [String:Any])?[kSecAttrGeneric as String] as? Data
        #endif
        if missing {
            guard allowCreation else { throw ShareError.missing }
            return try generate(replace:false)
        }
        if let stored, let verifier = LANVerifier(stored: stored) {return verifier}
        // Legacy items have no verifier. Only an explicit click can migrate one.
        guard authorize else { return nil }
        let key = try readSecret()
        let verifier = LANVerifier(key)
        try update(verifier, secret:nil)
        sessionKey = key
        return verifier
    }

    private func readSecret() throws -> String {
        #if DEBUG
        secretReads += 1
        guard let data = testKey else {throw ShareError.missing}
        #else
        var query = item
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {throw ShareError.missing}
        guard status == errSecSuccess, let data = result as? Data else {throw ShareError.keychain}
        #endif
        guard data.count == 32 else {throw ShareError.keychain}
        return data.map {String(format:"%02x",$0)}.joined()
    }

    func keyForCopy(_ verifier: LANVerifier) throws -> String {
        if let sessionKey, verifier.accepts(sessionKey[...]) {return sessionKey}
        let key = try readSecret()
        guard verifier.accepts(key[...]) else {throw ShareError.keychain}
        sessionKey = key
        return key
    }

    private func update(_ verifier: LANVerifier, secret: Data?) throws {
        #if DEBUG
        guard testKey != nil else {throw ShareError.missing}
        if let secret {testKey = secret}
        testVerifier = verifier.digest
        #else
        var changes: [String:Any] = [kSecAttrLabel as String:label, kSecAttrGeneric as String:verifier.digest]
        if let secret {changes[kSecValueData as String] = secret}
        let status = SecItemUpdate(item as CFDictionary,changes as CFDictionary)
        if status == errSecItemNotFound {throw ShareError.missing}
        guard status == errSecSuccess else {throw ShareError.keychain}
        #endif
    }

    func reset() throws -> LANVerifier {
        #if DEBUG
        if failReset {throw ShareError.keychain}
        #endif
        return try generate(replace:true)
    }

    private func generate(replace: Bool) throws -> LANVerifier {
        var bytes = [UInt8](repeating:0,count:32)
        guard SecRandomCopyBytes(kSecRandomDefault,bytes.count,&bytes) == errSecSuccess else {throw ShareError.secret}
        let key = bytes.map {String(format:"%02x",$0)}.joined()
        let verifier = LANVerifier(key)
        var create = !replace
        if replace {
            do {try update(verifier,secret:Data(bytes))}
            catch ShareError.missing {create = true}
        }
        if create {
            #if DEBUG
            testKey = Data(bytes)
            testVerifier = verifier.digest
            #else
            var record = item
            record[kSecAttrLabel as String] = label
            record[kSecAttrGeneric as String] = verifier.digest
            record[kSecValueData as String] = Data(bytes)
            guard SecItemAdd(record as CFDictionary,nil) == errSecSuccess else {throw ShareError.keychain}
            #endif
        }
        sessionKey = key
        return verifier
    }
}

// A wake can change all three values, including the private key and Studio instance ID.
struct EngineRoute:Sendable {
    let port:Int
    let model:String
    let key:String?
    var privateID=false
    var effort=ReasoningPolicy()
    var acceptEffort:(@MainActor @Sendable (String,ContinuousClock.Instant)->Void)?
}
typealias EngineProvider = @MainActor (_ mayWake:Bool) async -> EngineRoute?
// Only an engine startup failure can be retried. A stale or busy route still returns nil.
struct EngineStartFailure:Error {}

// Count the host once even if chat, loopback and its own LAN address are all busy.
struct DeviceActivity:Equatable {
    var remote=0
    var local=false
    var generating=false
    func count(includingHost:Bool=false)->Int {remote + (local || includingHost ? 1:0)}
}

// The UI only starts/stops a session. All sockets, queue mutations and callbacks
// for that session are serialized on its private queue.
final class LANServer {
    private var relay: LANRelay?
    var hasRequests:Bool { relay?.hasRequests ?? false }
    var hasEngineRequests:Bool { relay?.hasEngineRequests ?? false }
    func acceptsChat(_ id:String,one:Bool)->Bool {relay?.acceptsChat(id,one:one) ?? true}
    func blocksSwitch(one:Bool)->Bool {relay?.blocksSwitch(one:one) ?? false}
    var activity:DeviceActivity {relay?.activity ?? DeviceActivity()}
    var lastActivity:ContinuousClock.Instant? { relay?.lastActivity }
    func setUnifiedAccess(_ enabled:Bool) { relay?.setUnifiedAccess(enabled) }
    func updateRouting(_ routing:LocalRouting,unified:Bool) {relay?.updateRouting(routing,unified:unified)}
    func updateImage(_ options:ImageOptions) {relay?.updateImage(options)}
    func cancelRequests() {relay?.cancelRequests()}
    func start(host: LANHost, backendPort: Int, model: String, verifier: LANVerifier, upstreamModel:String?=nil, legacyID:String?=nil,
               preferredPort:Int=0, excluding:Int=0, one:Bool=false, scheduler:EngineScheduler?=nil, upstreamKey:String?=nil, engine:EngineProvider?=nil,image:ImageOptions?=nil,routing:LocalRouting?=nil,
               capabilities:[String]=[],reasoningLevels:[String]=[],onDevices:@escaping (DeviceActivity)->Void = {_ in},
               onUsage: @escaping (UsageCount) -> Void = {_ in}, onLoss: @escaping () -> Void) throws -> LANAccess {
        stop()
        guard host.available, host.accepts(host.ip), (1...65535).contains(backendPort), !model.isEmpty else {
            throw ShareError.network
        }
        let next = LANRelay(host: host, port: backendPort, model: model, verifier: verifier, scheduler:scheduler, upstreamModel:upstreamModel,legacyID:legacyID,
                            upstreamKey:upstreamKey, engine:engine,image:image,capabilities:capabilities,reasoningLevels:reasoningLevels,onDevices:onDevices,onUsage:onUsage)
        if one,model==LANAccess.alias,let routing {next.updateRouting(routing,unified:true)}
        let access = try next.listen(preferredPort,onLoss,excluding:excluding,one:one)
        relay = next
        return access
    }
    // This listener is always bound to loopback. LAN access still requires a verifier.
    func startLocal(port:Int,backendPort:Int,name:String,model:String,ollama:Bool,upstreamKey:String?=nil,
                    unified:Bool=false,scheduler:EngineScheduler?=nil,engine:EngineProvider?=nil,image:ImageOptions?=nil,routing:LocalRouting?=nil,
                    capabilities:[String]=[],onDevices:@escaping (DeviceActivity)->Void = {_ in},
                    onUsage:@escaping (UsageCount)->Void) throws {
        stop()
        guard (1024...65535).contains(port),routing != nil || port != backendPort else {throw ShareError.listener}
        let loopback=LANHost(ip:"127.0.0.1",mask:"255.0.0.0",interface:"lo0")
        let next=LANRelay(host:loopback,port:backendPort,model:model,verifier:LANVerifier(UUID().uuidString),
                          scheduler:scheduler,local:LocalAPI(name:name,ollama:ollama,unified:unified,routing:routing),upstreamKey:upstreamKey,engine:engine,
                          image:image,capabilities:capabilities,onDevices:onDevices,onUsage:onUsage)
        _=try next.listen(port,{})
        relay=next
    }
    func replaceKey(_ verifier: LANVerifier) {
        relay?.replaceKey(verifier)
    }
    func stop() {
        relay?.stop()
        relay = nil
    }
    deinit { stop() }
}

private final class LANSocket {
    let fd: Int32
    private let closed:DispatchGroup?
    init?(_ fd: Int32,closed:DispatchGroup?=nil) {
        guard fd >= 0 else { return nil }
        var yes: Int32 = 1
        guard fcntl(fd, F_SETFL, O_NONBLOCK) != -1, fcntl(fd, F_SETFD, FD_CLOEXEC) != -1,
              setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, 4) == 0 else {
            close(fd)
            return nil
        }
        self.fd = fd
        self.closed=closed
        closed?.enter()
    }
    deinit { close(fd); closed?.leave() }
    // A dispatch source must keep its descriptor alive until cancellation completes.
    func watch(_ source: DispatchSourceProtocol, _ action: @escaping () -> Void) {
        source.setCancelHandler { [self] in withExtendedLifetime(self) {} }
        source.setEventHandler(handler: action)
        source.resume()
    }
}

private final class Client {
    // Keep only routing hints that cannot be reconstructed from the validated body.
    struct Admission {
        var revision:UUID
        let hint:String?
        let owner:((LocalModel)->Bool)?
        let defaults:[String]
        var limit:Int?
        let reasoning:Bool?
    }
    let id=UUID()
    let socket: LANSocket
    let peer:in_addr_t
    var countsAsDevice=false
    let reader: DispatchSourceRead
    var writer: DispatchSourceWrite?
    var input = Data()
    var output = Data()
    var header: ChatHeader?
    var body: Data?
    var meter=ReplyMeter()
    var mayWake=false
    var target:LocalModel?
    var admission:Admission?
    var queuedContext:Int?
    var confirmEffort:(()->Void)?
    var requestedOne=false
    var scheduled=false
    var preparing:Task<Void,Never>?
    var task:URLSessionDataTask?
    // Locally spawned engines may explicitly reserve one slot. Let only
    // recognized batch servers handle a second One chat on this listener.
    var parallelModel:String? {
        guard requestedOne,mayWake,!isImage,let target else{return nil}
        guard target.backend == .studio ||
              (target.backend == .compatible && (target.apiEngine == .vllm || target.apiEngine == .sglang)) else{return nil}
        return target.id
    }
    var deferredForChat=false
    var isImage:Bool {header?.isImage==true}
    var isVideo:Bool {header?.route==ImageOptions.video}
    var responseLimit:Int {isVideo ? ImageResult.maxVideoResponse:ImageResult.maxResponse}
    var record:((UsageCount)->Void)?
    var privateBackend=false
    var countable=false
    var started:TimeInterval=0
    var received = false
    var responding = false
    var sentResponse = false
    var finished = false
    var deadline = DispatchTime.now() + 15
    var waitLimit = DispatchTime.distantFuture
    var writeDeadline = DispatchTime.distantFuture
    var upstreamTimeout: TimeInterval {
        isVideo ? EngineTimeout.video:header?.generation == true ? EngineTimeout.generation : EngineTimeout.control
    }
    func renewDeadline() {
        // Let URLSession report an idle upstream before the connection watchdog fires.
        deadline = .now() + (upstreamTimeout + 10)
    }
    init(_ socket: LANSocket, peer:in_addr_t, queue: DispatchQueue) {
        self.socket = socket
        self.peer=peer
        reader = DispatchSource.makeReadSource(fileDescriptor: socket.fd, queue: queue)
    }
}

private struct LocalAPI {
    let name:String
    let ollama:Bool
    var unified:Bool
    var routing:LocalRouting?
    var publicID:String {unified ? LANAccess.alias:name}
    var ids:[String] {names(native:false)}
    var tags:[String] {names(native:true)}
    private func names(native:Bool)->[String] {
        guard let routing else{return native && !ollama ? []:[publicID]}
        let models=native ? routing.nativeChoices:routing.choices
        guard !models.isEmpty else{return []}
        var seen:Set<String>=[LANAccess.alias]
        let names=models.map(\.name).filter{seen.insert($0).inserted}
        return unified ? [LANAccess.alias]+names:names+[LANAccess.alias]
    }

    func payload(_ input:Object,route:String,model:String,meter:inout ReplyMeter)throws->(Data,Bool) {
        guard input["text_model"]==nil else{throw Rejection.bad}
        var body=input
        if unified {
            let id=body["model"] ?? (route=="/api/show" ? body["name"]:nil)
            guard id as? String == LANAccess.alias,
                  !route.hasPrefix("/api/") || body["name"]==nil || body["name"] as? String == LANAccess.alias
            else{throw Rejection.route}
        } else {
            let requested=body["model"] ?? body["name"] ?? name
            guard let id=requested as? String,id==model || id==name ||
                (ollama && ollamaAlternate(name)==id),
                !route.hasPrefix("/api/") || body["name"]==nil || body["name"] as? String==id else{throw Rejection.route}
        }
        body["model"]=model
        if route=="/api/show" {body["name"]=model}
        meter.streaming = !route.hasPrefix("/api/") && body["stream"] as? Bool == true
        meter.native=(route=="/api/chat" || route=="/api/generate") && body["stream"] as? Bool != false
        meter.responses = route=="/v1/responses"
        if route.hasPrefix("/api/") {
            body["keep_alive"]=nil // ownership stays with the launcher
        }else if route.hasSuffix("/completions"),body["stream"] as? Bool == true {
            var options=body["stream_options"] as? [String:Any] ?? [:]
            meter.includeUsage=options["include_usage"] as? Bool == true
            options["include_usage"]=true
            body["stream_options"]=options
        }
        // Keep the running engine's native validation for unusual clients, but never
        // wake it for malformed requests, preload probes or metadata queries.
        return (try JSONSerialization.data(withJSONObject:body),LocalRouting.canActivate(input,route:route))
    }
}

private struct ChatHeader {
    let route:String
    let multipartType:String?
    let conversation:UUID?
    var isImage:Bool {ImageOptions.isMedia(route)}
    var selector:String {route==ImageOptions.video ? "video_model":isImage ? "image_model":"text_model"}
    var generation:Bool {length>0 && route != "/api/show"}
    let length: Int
    let list: Bool

    // Exactly one HTTP request per connection. No client header is forwarded.
    static func parse(_ data: Data, verifier: LANVerifier, local:LocalAPI?, image:ImageOptions?, sharedOne:Bool=false) throws -> ChatHeader {
        guard let raw = String(data: data, encoding: .ascii) else { throw Rejection.bad }
        var lines = raw.components(separatedBy: "\r\n")
        let request = lines.removeFirst().split(separator: " ")
        guard request.count == 3, ["HTTP/1.0", "HTTP/1.1"].contains(request[2]) else { throw Rejection.bad }
        var headers = [String: String]()
        for line in lines {
            guard let sep = line.firstIndex(of: ":"), sep != line.startIndex else { throw Rejection.bad }
            let name = line[..<sep].lowercased()
            guard !name.contains(where: { $0.isWhitespace }), !line.contains("\n"), !line.contains("\r"),
                  headers[name] == nil else { throw Rejection.bad }
            headers[name] = line[line.index(after: sep)...].trimmingCharacters(in: .whitespaces)
        }
        let path=String(request[1]),get=request[0]=="GET"
        // Normalize local aliases before capability matching, wake checks and forwarding.
        let relative=["/models","/responses","/chat/completions","/completions",
                      "/images/generations","/images/edits","/videos/generations"].contains(path) || path.hasPrefix("/models/")
        let route=local != nil && relative ? "/v1"+path:path
        let list=get && (route=="/v1/models" || route.hasPrefix("/v1/models/") ||
            route==OpenCodeDiscovery.catalog || (local != nil && route==OpenCodeDiscovery.bootstrap))
        let imageCall=request[0]=="POST" && ImageOptions.isMedia(route)
        let chat=request[0]=="POST" && route=="/v1/chat/completions"
        if let local {
            guard headers["origin"]==nil,let host=headers["host"]?.split(separator:":").first,
                  ["127.0.0.1","localhost"].contains(host) else{throw Rejection.unauthorized}
            let ollama = local.routing.map{!$0.nativeChoices.isEmpty} ?? local.ollama
            let info=["/health"]+(ollama ? ["/api/tags","/api/version","/api/ps"]:[])
            let calls=["/v1/chat/completions","/v1/completions","/v1/responses"] +
                (ollama ? ["/api/chat","/api/generate","/api/show"]:[])
            let textCall=request[0]=="POST" && calls.contains(route)
            guard list || (get && info.contains(route)) || (local.routing != nil ? imageCall || textCall : (image != nil ? imageCall:textCall)) else{throw Rejection.route}
        }else{
            let auth = headers["authorization"]?.split(separator: " ") ?? []
            guard auth.count == 2, auth[0].lowercased() == "bearer", verifier.accepts(auth[1]) else {
                throw Rejection.unauthorized
            }
            guard list || (sharedOne ? (chat || imageCall):(image != nil ? imageCall:chat)) else {throw Rejection.route}
        }
        guard headers["transfer-encoding"] == nil, headers["content-encoding"] == nil else { throw Rejection.bad }
        let size = headers["content-length"] ?? "0"
        guard size.utf8.allSatisfy({ (48...57).contains($0) }), let length = Int(size),
              get ? length == 0 : length > 0 else { throw Rejection.bad }
        var multipartType:String?
        if !get {
            let contentType=headers["content-type"] ?? ""
            let type=contentType.components(separatedBy:";").first?.trimmingCharacters(in:.whitespaces).lowercased()
            if local != nil || sharedOne,route==ImageOptions.edit,type=="multipart/form-data" {
                multipartType=contentType
            }else if type != "application/json" {throw Rejection.bad}
        }
        let multi=local != nil && route==ImageOptions.edit && ((image?.referenceLimit ?? 0)>1 ||
            local?.routing?.images.values.contains(where:{$0.referenceLimit>1})==true)
        let maxImageBytes=(multi ? 86:16)*1_048_576
        guard length <= (imageCall ? maxImageBytes:(local==nil ? 1_048_576:32*1_048_576)) else { throw Rejection.large }
        let conversation=local != nil && imageCall ? headers["x-glimmer-conversation"].flatMap(UUID.init(uuidString:)):nil
        return ChatHeader(route:route,multipartType:multipartType,conversation:conversation,length:length,list:list)
    }

    private typealias JSON = [String: Any]

    // Tool and response schemas can refer only to definitions inside the document.
    private static func validate(_ value: Any, depth: Int = 0) throws {
        guard depth <= 64 else { throw Rejection.bad }
        if let fields = value as? JSON {
            for (k,v) in fields {
                if ["$ref", "$recursiveRef", "$dynamicRef"].contains(k),
                   (v as? String)?.hasPrefix("#") != true { throw Rejection.bad }
                try validate(v, depth:depth+1)
            }
        } else if let array = value as? [Any] {
            for v in array { try validate(v, depth:depth+1) }
        }
    }

    private static func responseFormat(_ raw:Any)throws->JSON {
        guard let format=raw as? JSON,let type=format["type"] as? String else{throw Rejection.bad}
        if type=="text" || type=="json_object" {
            guard format["json_schema"]==nil || format["json_schema"] is NSNull else{throw Rejection.bad}
            return ["type":type]
        }
        guard type=="json_schema",let spec=format["json_schema"] as? JSON,
              let name=spec["name"] as? String,name.wholeMatch(of:#/[A-Za-z0-9_-]{1,64}/#) != nil,
              let schema=spec["schema"] as? JSON else{throw Rejection.bad}
        try validate(schema)
        var clean:JSON=["name":name,"schema":schema]
        if let description=spec["description"],!(description is NSNull) {
            guard description is String else{throw Rejection.bad}
            clean["description"]=description
        }
        if let strict=spec["strict"],!(strict is NSNull) {
            guard CFGetTypeID(strict as AnyObject)==CFBooleanGetTypeID() else{throw Rejection.bad}
            clean["strict"]=strict
        }
        return ["type":type,"json_schema":clean]
    }

    private static func function(_ obj: JSON, call: Bool = false) throws -> JSON {
        guard obj["type"] as? String == "function", let info = obj["function"] as? JSON,
              let name = info["name"] as? String, !name.isEmpty else { throw Rejection.bad }
        var fn: JSON = ["name":name]
        var result: JSON = ["type":"function"]
        if call {
            guard let arguments = info["arguments"] as? String, let id = obj["id"] as? String else { throw Rejection.bad }
            result["id"] = id
            fn["arguments"] = arguments
        } else {
            fn["description"] = info["description"] as? String
            fn["strict"] = info["strict"] as? Bool
            if let schema = info["parameters"] as? JSON {
                try validate(schema)
                fn["parameters"] = schema
            }
        }
        result["function"] = fn
        return result
    }

    private static func message(_ item: JSON) throws -> JSON {
        guard let role = item["role"] as? String, ["system","user","assistant","tool","developer"].contains(role),
              Set(item.keys).isDisjoint(with: ["images","file","image_url","audio","video_url","attachments"])
        else { throw Rejection.bad }
        var result: JSON = ["role":role]
        result["name"] = item["name"] as? String
        if role == "tool" {
            guard let id = item["tool_call_id"] as? String else { throw Rejection.bad }
            result["tool_call_id"] = id
        }
        if role == "assistant" {
            result["reasoning_content"] = item["reasoning_content"] as? String
            if let refusal=item["refusal"] as? String,refusal.contains(where:{!$0.isWhitespace}) {
                result["refusal"]=refusal
            }
            if let calls = item["tool_calls"] as? [JSON] {
                guard calls.count <= 256 else { throw Rejection.bad }
                result["tool_calls"] = try calls.map { try function($0, call:true) }
            }
        }
        if let text = item["content"] as? String { result["content"] = text }
        else if let parts = item["content"] as? [JSON], !parts.isEmpty {
            if role=="user",parts.contains(where:{($0["type"] as? String) != "text"}) {
                result["content"]=try parts.map { part -> JSON in
                    if part["type"] as? String=="text",let text=part["text"] as? String {
                        return ["type":"text","text":text]
                    }
                    if part["type"] as? String=="input_audio" {
                        guard let audio=part["input_audio"] as? JSON,audio["format"] as? String=="wav",
                              let raw=audio["data"] as? String,let bytes=Data(base64Encoded:raw),bytes.count>44,
                              bytes.prefix(4).elementsEqual("RIFF".utf8),bytes[8..<12].elementsEqual("WAVE".utf8),
                              bytes[4..<8].reversed().reduce(0,{$0*256+Int($1)})==bytes.count-8 else{throw Rejection.bad}
                        return ["type":"input_audio","input_audio":["format":"wav","data":raw]]
                    }
                    if part["type"] as? String=="video_url" {
                        let prefix="data:video/mp4;base64,"
                        guard let url=(part["video_url"] as? JSON)?["url"] as? String,url.hasPrefix(prefix),
                              let data=Data(base64Encoded:String(url.dropFirst(prefix.count))),ImageResult.mp4(data)
                        else{throw Rejection.bad}
                        return ["type":"video_url","video_url":["url":url]]
                    }
                    guard part["type"] as? String=="image_url",let image=part["image_url"] as? JSON,
                          let url=image["url"] as? String,
                          let prefix=["data:image/png;base64,","data:image/jpeg;base64,"].first(where:url.hasPrefix),
                          let data=Data(base64Encoded:String(url.dropFirst(prefix.count))),
                          ImageStore.validInput(data),(data.first==137)==prefix.contains("png") else{throw Rejection.bad}
                    return ["type":"image_url","image_url":["url":url]]
                }
                return result
            }
            result["content"] = try parts.map { part -> String in
                guard part["type"] as? String == "text", let text = part["text"] as? String else { throw Rejection.bad }
                return text
            }.joined(separator:"\n")
        } else if result["tool_calls"] != nil ||
            (result["refusal"] != nil && (item["content"]==nil || item["content"] is NSNull)) { result["content"] = "" }
        else { throw Rejection.bad }
        return result
    }

    static func sharedChat(_ obj:Object,model:String,legacyID:String?,meter:inout ReplyMeter,one:Bool=false)throws->Object {
        guard let id=obj["model"] as? String,id==model || id==legacyID,let messages = obj["messages"] as? [JSON],
              (1...4096).contains(messages.count),
              one || obj["text_model"]==nil,
              Set(obj.keys).isDisjoint(with: ["images","files","image_url","audio","input_audio","video_url","image_model","video_model","attachments","web_search_options"])
        else { throw Rejection.bad }
        // Never hand a remote URL, arbitrary header or model management option to the local engine.
        var clean: JSON = ["model":model, "messages":try messages.map{try message($0)}]
        let intent=LocalRouting.reasoningRequest(obj)
        if one {
            clean["text_model"]=obj["text_model"]
            // Preserve the routing preference when a validated budget is parsed again after queuing.
            if intent.enabled || intent.budget>0 {clean["think"]=intent.enabled}
        }
        if let format=obj["response_format"],!(format is NSNull) {
            clean["response_format"]=try responseFormat(format)
        }
        if let value=obj["modalities"],!(value is NSNull) {
            guard let modes=value as? [String],modes.allSatisfy({$0=="text"}) else{throw Rejection.bad}
        }
        for key in ["stream","parallel_tool_calls"] {
            guard let flag=obj[key],!(flag is NSNull) else{continue}
            guard CFGetTypeID(flag as AnyObject)==CFBooleanGetTypeID() else{throw Rejection.bad}
            clean[key]=flag
        }
        let ranges=[("temperature",0.0...2),("top_p",0.0...1),
                    ("frequency_penalty",-2.0...2),("presence_penalty",-2.0...2)]
        for (key,range) in ranges {
            guard let value=obj[key],!(value is NSNull) else{continue}
            guard CFGetTypeID(value as AnyObject) != CFBooleanGetTypeID(),let number=value as? Double,
                  range.contains(number) else{throw Rejection.bad}
            clean[key]=number
        }
        for key in ["max_tokens","max_completion_tokens"] {
            guard let value=obj[key],!(value is NSNull) else{continue}
            guard CFGetTypeID(value as AnyObject) != CFBooleanGetTypeID(),let tokens=value as? Int,
                  (1...131072).contains(tokens) else{throw Rejection.bad}
            clean[key]=tokens
        }
        if let stop=obj["stop"],!(stop is NSNull) {
            if !(stop is String) {
                guard let parts=stop as? [String],parts.count<=16 else{throw Rejection.bad}
            }
            clean["stop"]=stop
        }
        if let effort=intent.effort ?? obj["reasoning_effort"] as? String ?? (obj["reasoning"] as? Object)?["effort"] as? String {
            clean["reasoning_effort"]=effort
        }
        clean.merge(intent.budgetFields){_,value in value}
        if let tools = obj["tools"], !(tools is NSNull) {
            guard let functions = tools as? [JSON], functions.count <= 256 else { throw Rejection.bad }
            clean["tools"] = try functions.map { try function($0) }
        }
        if let choice=obj["tool_choice"],!(choice is NSNull) {
            if let item=choice as? JSON {clean["tool_choice"]=try function(item)}
            else if let mode=choice as? String,["auto","none","required"].contains(mode) {clean["tool_choice"]=mode}
            else{throw Rejection.bad}
        }
        if clean["stream"] as? Bool == true {
            meter.streaming=true
            meter.includeUsage = (obj["stream_options"] as? JSON)?["include_usage"] as? Bool == true
            clean["stream_options"] = ["include_usage":true]
        }
        guard LocalRouting.canActivate(clean,route:"/v1/chat/completions") else{throw Rejection.bad}
        return clean
    }

    // Recheck the selected engine after queuing without decoding inline media twice.
    static func encodeSharedChat(_ clean:Object,upstreamModel:String,capabilities:[String])throws->Data {
        guard LocalRouting.chatInputs(clean,route:"/v1/chat/completions").isSubset(of:capabilities) else{throw Rejection.bad}
        var wire=clean
        wire["model"]=upstreamModel
        wire["text_model"]=nil
        wire["think"]=nil
        return try JSONSerialization.data(withJSONObject:wire)
    }
}

enum Rejection: Int, Error {
    case bad = 400, unauthorized = 401, route = 404, continuation = 409, large = 413, effort = 422, busy = 429, backend = 502, unavailable = 503
    var message: String {
        switch self {
        case .busy: return "排队已满，请稍后再试。"
        case .bad: return "请检查模型、请求参数和输入内容。"
        case .route: return "不支持该接口。"
        case .continuation: return "原模型无法继续 请指定模型或重新发送完整对话"
        case .effort: return "当前可用模型不支持此思考档位 请刷新模型列表或省略档位"
        case .unauthorized: return "请提供有效的访问密钥。"
        case .large: return "请求过大，请缩短对话或减小图片。"
        case .backend: return "本机模型未完成请求。"
        case .unavailable: return "本机模型暂不可用，请稍后重试。"
        }
    }
}

private final class LANRelay: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let host: LANHost
    private var baseURL=""
    private var local:LocalAPI?
    // Keep only fingerprints on this listener, never prompts or reusable token lists.
    private enum Reference:Equatable {
        case response(SHA256.Digest),tokens(SHA256.Digest)
        init?(_ value:Any,route:String) {
            if route=="/v1/responses",let key=ReplyMeter.responseKey(value) {
                self = .response(key)
            }else if route=="/api/generate",let key=ReplyMeter.tokenKey(value) {
                self = .tokens(key)
            }else{return nil}
        }
    }
    private struct Owner:Equatable {
        let id:String,port:Int?,version:String
        init(_ model:LocalModel) {id=model.id;port=model.servicePort;version=model.routingKey}
        func matches(_ model:LocalModel)->Bool {id==model.id && port==model.servicePort && version==model.routingKey}
    }
    // Message references must not evict the response or Ollama continuation history.
    private struct Owners {
        private var entries=[(key:Reference,owner:Owner?)]()
        func resolve(_ key:Reference,matching prior:Owner?)throws->Owner {
            guard let owner=entries.first(where:{$0.key==key})?.owner,prior==nil || owner==prior
            else{throw Rejection.continuation}
            return owner
        }
        mutating func remember(_ key:Reference,owner:Owner) {
            var value:Owner?=owner
            if let index=entries.firstIndex(where:{$0.key==key}),entries.remove(at:index).owner != owner {
                value=nil // Different engines issued the same ID.
            }
            if entries.count==256 {entries.removeFirst()}
            entries.append((key,value))
        }
    }
    private var references=Owners(),itemOwners=Owners()
    // Never use the loopback authorization path for a network request.
    private var sharedRouting:LocalRouting?
    let model: String
    private let legacyID:String?
    private let initial:EngineRoute
    private let engine:EngineProvider?
    private var image:ImageOptions?
    private var capabilities:[String]
    private var reasoningLevels:[String]
    private let scheduler:EngineScheduler?
    private var lastCompletion:ContinuousClock.Instant?
    private var verifier: LANVerifier
    private let queue = DispatchQueue(label: "local.mooebing.glimmer.share")
    private var listener: DispatchSourceRead?
    private let listenerClosed=DispatchGroup()
    private var timer: DispatchSourceTimer?
    private var clients = [Int32: Client]()
    private var devices=DeviceActivity()
    private let onDevices:(DeviceActivity)->Void
    private var waiting = [Client]()
    private var active=[UUID:Client]()
    private var full:Bool {active.count+waiting.count >= EngineTimeout.maxJobs}
    private var session: URLSession?

    private let onUsage:(UsageCount)->Void
    init(host: LANHost, port: Int, model: String, verifier: LANVerifier, scheduler:EngineScheduler?, local:LocalAPI?=nil, upstreamModel:String?=nil,legacyID:String?=nil,
         upstreamKey:String?, engine:EngineProvider?, image:ImageOptions?, capabilities:[String],reasoningLevels:[String]=[],
         onDevices:@escaping (DeviceActivity)->Void = {_ in}, onUsage:@escaping (UsageCount)->Void) {
        self.scheduler=scheduler
        self.initial=EngineRoute(port:port,model:upstreamModel ?? model,key:upstreamKey)
        self.legacyID=legacyID
        self.engine=engine
        self.image=image
        self.capabilities=capabilities
        self.reasoningLevels=reasoningLevels
        self.onDevices=onDevices
        self.onUsage=onUsage
        self.local=local
        self.host = host
        self.model = model
        self.verifier = verifier
    }

    func listen(_ preferredPort:Int,_ onLoss: @escaping () -> Void,excluding:Int=0,one:Bool=false) throws -> LANAccess {
        try queue.sync {
            guard let socket = LANSocket(Darwin.socket(AF_INET, SOCK_STREAM, 0),closed:listenerClosed) else { throw ShareError.listener }
            var reuse: Int32 = 1
            setsockopt(socket.fd, SOL_SOCKET, SO_REUSEADDR, &reuse, 4)
            var address = sockaddr_in()
            address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            address.sin_family = sa_family_t(AF_INET)
            address.sin_addr.s_addr = inet_addr(host.ip)
            let first=host.suggestedPort(one:one,excluding:excluding)
            let fixed=local != nil || (preferredPort != excluding && (host.firstPort...11524).contains(preferredPort))
            let ports=fixed ? [preferredPort] : Array(first...11524)+Array(host.firstPort..<first)
            let bound = ports.first { port in
                guard port != excluding else{return false}
                address.sin_port = UInt16(port).bigEndian
                return withUnsafePointer(to: &address) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        Darwin.bind(socket.fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
                    }
                }
            }
            if bound==nil && fixed && errno==EADDRINUSE {
                throw ShareError.portBusy(preferredPort)
            }
            guard let bound, Darwin.listen(socket.fd, 16) == 0 else { throw ShareError.listener }
            let cfg = URLSessionConfiguration.ephemeral
            cfg.connectionProxyDictionary = [:]
            cfg.timeoutIntervalForRequest = EngineTimeout.control
            cfg.httpCookieStorage = nil
            cfg.urlCredentialStorage = nil
            cfg.urlCache = nil
            let callbacks = OperationQueue()
            callbacks.maxConcurrentOperationCount = 1
            callbacks.underlyingQueue = queue
            session = URLSession(configuration: cfg, delegate: self, delegateQueue: callbacks)
            let source = DispatchSource.makeReadSource(fileDescriptor: socket.fd, queue: queue)
            listener = source
            socket.watch(source) { [weak self] in self?.accept(socket.fd) }
            let timer = DispatchSource.makeTimerSource(queue: queue)
            self.timer = timer
            // Only the shared listener needs to monitor the network while idle.
            if local != nil {timer.schedule(deadline:.distantFuture)}
            else {timer.schedule(deadline:.now()+1,repeating:1)}
            timer.setEventHandler { [weak self] in
                guard let self, listener != nil else { return }
                guard local != nil || host.available else { shutdownRelay(); onLoss(); return }
                if let scheduler {
                    for c in active.values where c.scheduled {
                        c.deadline=scheduler.watchdog(c.id,deadline:c.deadline,waitLimit:c.waitLimit)
                    }
                }
                let now=DispatchTime.now()
                for c in clients.values where c.deadline <= now || c.writeDeadline <= now {
                    if c.waitLimit != .distantFuture {expireQueued(c)}
                    else {drop(c)}
                }
            }
            timer.resume()
            baseURL="http://\(host.ip):\(bound)/v1"
            return LANAccess(url:baseURL, verifier:verifier, model:model)
        }
    }

    var hasRequests:Bool { queue.sync { !clients.isEmpty } }
    // Preconnected sockets and catalog queries have not acquired an engine.
    var hasEngineRequests:Bool { queue.sync { !active.isEmpty || !waiting.isEmpty } }
    // Only routed generations can change the model or mode. Include requests
    // still waiting on this listener, before they reach the shared scheduler.
    func acceptsChat(_ id:String,one:Bool)->Bool {
        queue.sync {
            clients.values.allSatisfy { client in
                guard client.mayWake,!client.finished,let target=client.target else{return true}
                return target.id==id && client.requestedOne==one
            }
        }
    }
    func blocksSwitch(one:Bool)->Bool {
        // A scheduled peer waiting for our permit does not own the engine.
        queue.sync {
            if one,!active.isEmpty,active.values.allSatisfy({$0.scheduled}) {return false}
            return !active.isEmpty || !waiting.isEmpty
        }
    }
    var activity:DeviceActivity {queue.sync {devices}}
    var lastActivity:ContinuousClock.Instant? { queue.sync { lastCompletion } }
    func updateRouting(_ routing:LocalRouting,unified:Bool) {
        queue.sync {
            // A fixed share can learn new levels after the engine loads. Keep its single-ID boundary.
            if local==nil,!unified {
                if routing.current.name==model {
                    capabilities=routing.current.capabilityLabels
                    reasoningLevels=routing.current.intensityLevels
                }
                return
            }
            // Requests in this queue already have their own target and mode.
            if routing.isReady,!routing.current.isImage,let limit=routing.contextLimit(routing.current),limit>0 {
                // Remember a small window for pending clients even after switching to a spare.
                for client in waiting+active.values where client.admission != nil && client.target?.id==routing.current.id {
                    client.queuedContext=limit
                }
            }
            if local==nil {sharedRouting=routing;return}
            local=LocalAPI(name:routing.current.name,ollama:LocalRouting.ollama(routing.current),unified:unified,routing:routing)
        }
    }
    func cancelRequests() {queue.sync {disconnectClients()}}
    func updateImage(_ options:ImageOptions) {
        queue.sync {
            if let id=local?.routing?.current.id {local?.routing?.images[id]=options}
            else if let id=sharedRouting?.current.id {sharedRouting?.images[id]=options}
            else {image=options}
        }
    }
    func setUnifiedAccess(_ enabled:Bool) {
        queue.sync {
            guard local != nil,local?.unified != enabled else{return}
            disconnectClients()
            local?.unified=enabled
        }
    }
    func stop() {
        queue.sync { shutdownRelay() }
        // Dispatch cancellation runs on queue. Wait outside it for close(2) before
        // rebinding the same port, without waiting for client sockets or URLSession.
        _ = listenerClosed.wait(timeout:.now() + .milliseconds(250))
    }

    func replaceKey(_ next: LANVerifier) {
        queue.sync {
            guard verifier != next else { return }
            verifier = next
            // Withdraw existing authorizations without moving the listening port.
            disconnectClients()
        }
    }

    // At most 16 live sockets. Keep no address history or separate peer registry.
    private func updateDevices() {
        var peers=Set(clients.values.compactMap { $0.countsAsDevice ? $0.peer:nil })
        let local=peers.remove(inet_addr(host.ip)) != nil
        // A model-list lookup or a request still preparing its engine is not inference.
        let generating=clients.values.contains{$0.countsAsDevice && $0.mayWake && $0.started>0}
        let next=DeviceActivity(remote:peers.count,local:local,generating:generating)
        guard next != devices else{return}
        devices=next
        onDevices(next)
    }

    private func disconnectClients() {
        waiting.removeAll()
        for c in clients.values { c.countsAsDevice=false; drop(c) }
        if devices.count()>0 {updateDevices()}
    }

    private func shutdownRelay() {
        listener?.cancel()
        listener = nil
        timer?.cancel()
        timer = nil
        disconnectClients()
        session?.invalidateAndCancel()
        session = nil
    }

    private func accept(_ fd: Int32) {
        guard listener != nil else { return }
        var peer = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let descriptor = withUnsafeMutablePointer(to: &peer) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.accept(fd, $0, &length) }
        }
        guard let socket = LANSocket(descriptor) else { return }
        var address = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        guard clients.count < (image==nil && (local?.routing ?? sharedRouting)?.images.isEmpty != false ? 16:5), inet_ntop(AF_INET, &peer.sin_addr, &address, socklen_t(address.count)) != nil,
              local != nil ? String(cString:address)=="127.0.0.1" : (host.accepts(String(cString: address)) && host.available) else { return }
        let client = Client(socket, peer:host.deviceAddress(peer.sin_addr.s_addr), queue: queue)
        if local != nil && clients.isEmpty {timer?.schedule(deadline:.now()+1,repeating:1)}
        clients[descriptor] = client
        socket.watch(client.reader) { [weak self, weak client] in
            if let client { self?.read(client) }
        }
    }

    private func drop(_ c: Client) {
        guard clients[c.socket.fd] === c else { return }
        clients.removeValue(forKey: c.socket.fd)
        if local != nil && clients.isEmpty {timer?.schedule(deadline:.distantFuture)}
        if c.countsAsDevice {updateDevices()}
        c.reader.cancel()
        c.writer?.cancel()
        shutdown(c.socket.fd, SHUT_RDWR)
        release(c)
    }

    private func expireQueued(_ c:Client) {
        // Release the permit before notifying a potentially slow reader.
        release(c)
        c.waitLimit = .distantFuture
        c.deadline = .now()+15
        reject(c,.unavailable)
    }

    private func release(_ c:Client) {
        let queued=waiting.count
        waiting.removeAll { $0 === c }
        if active.removeValue(forKey:c.id) != nil {
            if c.mayWake,c.waitLimit == .distantFuture {lastCompletion = .now}
            let transition=c.preparing
            transition?.cancel()
            c.preparing=nil
            c.task?.cancel()
            c.task = nil
            if c.scheduled,let scheduler {
                let id=c.id
                let reply=c.header?.conversation.flatMap(scheduler.conversationReply)
                if transition != nil || reply != nil {
                    // Release the socket now, but let a load already handed to the
                    // engine settle before the next request attempts a switch.
                    Task {await transition?.value;await reply?.value;scheduler.leave(id)}
                }else {scheduler.leave(id)}
            }
        }else if waiting.count==queued {return}
        next()
    }

    private func read(_ c: Client) {
        var bytes = [UInt8](repeating: 0, count: 16384)
        let n = recv(c.socket.fd, &bytes, bytes.count, 0)
        if n < 0 && (errno == EAGAIN || errno == EINTR) { return }
        guard n > 0, !c.received else { drop(c); return }
        c.input.append(bytes, count: n)
        do {
            if c.header == nil {
                guard let end = c.input.range(of: Data("\r\n\r\n".utf8)) else {
                    if c.input.count > 16384 { throw Rejection.large }
                    return
                }
                guard end.lowerBound <= 16384 else { throw Rejection.large }
                let header = try ChatHeader.parse(c.input[..<end.lowerBound], verifier: verifier, local:local,image:image,sharedOne:sharedRouting != nil)
                // Reserve the last socket for status queries. Count partial uploads before buffering them.
                if header.isImage && (full || clients.values.filter({$0.isImage}).count>=EngineTimeout.maxJobs) {throw Rejection.busy}
                c.header=header
                c.input.removeSubrange(..<end.upperBound)
            }
            guard let header = c.header, c.input.count >= header.length else { return }
            guard c.input.count == header.length else { throw Rejection.bad }
            c.received = true
            if let local,header.route=="/api/tags" {
                sendJSON(c,200,try JSONSerialization.data(withJSONObject:["models":local.tags.map{["model":$0,"name":$0]}]))
                return
            }
            if header.route=="/health" {sendJSON(c,200,Data(#"{"status":"ok"}"#.utf8));return}
            if header.list {
                // The authenticated LAN relay only exposes its selected model.
                let requested:String?
                if !header.route.hasPrefix("/v1/models/") {requested=nil}
                else {
                    guard let id=String(header.route.dropFirst("/v1/models/".count)).removingPercentEncoding else{throw Rejection.route}
                    requested=id
                }
                let items:[Object]
                if let local,let routing=local.routing {items=routing.listing(requested.map{[$0]} ?? local.ids,local:true)}
                else if let sharedRouting {items=sharedRouting.listing([LANAccess.alias])}
                else {
                    let vision=image==nil && capabilities.contains("视觉")
                    var row=publishedModel(local?.publicID ?? model,chat:image==nil ? capabilities:nil,
                                           vision:vision,images:image.map{[$0]} ?? [],localName:local?.publicID)
                    if image==nil,!reasoningLevels.isEmpty {row["reasoning_levels"]=reasoningLevels}
                    items=[row]
                }
                let data:Data
                if let requested {
                    // Resolve only against the authorized listing. No engine wake or switch.
                    guard let row=items.first(where:{$0["id"] as? String==requested}) else{throw Rejection.route}
                    data=try JSONSerialization.data(withJSONObject:row)
                }else{
                    var list:Object=["object":"list","data":items]
                    if header.route==OpenCodeDiscovery.catalog {
                        // Never pass the local variant list or engine names to a LAN caller.
                        var rows=items
                        if local==nil,!rows.isEmpty {
                            if let sharedRouting {rows[0]["context_length"]=sharedRouting.contextLength(for:sharedRouting.choices)}
                            let chat=sharedRouting?.choices.filter{!$0.isImage}.flatMap(\.routingCapabilities) ?? capabilities
                            var caps=rows[0]["capabilities"] as? Object ?? [:]
                            caps["chat_vision"]=chat.contains("视觉")
                            caps["reasoning"]=chat.contains("思考") || rows[0]["reasoning_levels"] != nil
                            rows[0]["capabilities"]=caps
                        }
                        list["data"]=OpenCodeDiscovery.rows(rows)
                    }else if let local {
                        if header.route==OpenCodeDiscovery.bootstrap,let port=URL(string:baseURL)?.port {
                            list=OpenCodeDiscovery.config(port:port,models:items)
                        }else{
                            list["glimmer"]=localAgentInfo(baseURL:baseURL,models:items,routed:local.routing != nil)
                        }
                    }
                    data=try JSONSerialization.data(withJSONObject:list)
                }
                if local==nil {c.countsAsDevice=true;updateDevices()}
                sendJSON(c, 200, data)
                return
            }
            guard !full else { throw Rejection.busy }
            var payload=Object()
            if !header.isImage,header.length>0 {
                guard let object=try JSONSerialization.jsonObject(with:c.input) as? Object else{throw Rejection.bad}
                if PDFInput.contains(object,route:header.route) {
                    try readPDF(c,header,object)
                    return
                }
                payload=object
            }
            submit(c,header,payload)
        } catch { reject(c, error as? Rejection ?? .bad) }
    }

    // Never block the socket queue or start a model for a failed/abandoned PDF.
    private static let pdfSlots=DispatchSemaphore(value:2)
    private func readPDF(_ c:Client,_ header:ChatHeader,_ object:Object)throws {
        guard Self.pdfSlots.wait(timeout:.now()) == .success else{throw Rejection.busy}
        c.input=Data()
        c.deadline = .now()+15
        DispatchQueue.global(qos:.userInitiated).async { [weak self,weak c] in
            defer {Self.pdfSlots.signal()}
            let expanded=Result {try PDFInput.expand(object,route:header.route)}
            self?.queue.async { [weak self,weak c] in
                guard let self,let c,self.clients[c.socket.fd] === c,!c.responding else{return}
                do {
                    let payload=try expanded.get()
                    guard !self.full else{throw Rejection.busy}
                    self.submit(c,header,payload)
                } catch let error as PDFInput.Failure {
                    let body=["error":["message":error.message,"type":"invalid_request_error","code":error.code]]
                    self.sendJSON(c,error.status,(try? JSONSerialization.data(withJSONObject:body)) ?? Data())
                } catch { self.reject(c,error as? Rejection ?? .bad) }
            }
        }
    }

    private func submit(_ c:Client,_ header:ChatHeader,_ obj:Object) {
        do {
            if local != nil || sharedRouting != nil {
                try readRouted(c,header,obj)
            }else if let image {
                c.body=try image.payload(c.input,route:header.route,publicID:model,engineID:initial.model)
                c.mayWake=true
            }else{
                c.meter.chatChoices=1
                let chat=try ChatHeader.sharedChat(obj,model:model,legacyID:legacyID,meter:&c.meter)
                c.body=try ChatHeader.encodeSharedChat(chat,upstreamModel:initial.model,capabilities:capabilities)
                c.mayWake=true
            }
            if c.mayWake {c.countsAsDevice=true;updateDevices()}
            c.input = Data()
            // Start the upstream idle timeout only on dispatch. A long, healthy
            // stream ahead of us must not consume a queued client's idle budget.
            c.waitLimit = .now() + (scheduler?.queueLifetime ?? EngineTimeout.queue)
            c.deadline = c.waitLimit
            waiting.append(c)
            next()
        } catch { reject(c, error as? Rejection ?? .bad) }
    }

    private func readRouted(_ c:Client,_ header:ChatHeader,_ payload:Object)throws {
        var api=local,options=image,engineID=initial.model
        var object=payload
        if let contentType=header.multipartType {
            object=try ImageOptions.multipart(c.input,contentType:contentType)
        }else if header.isImage,header.length>0 {
            guard let value=try JSONSerialization.jsonObject(with:c.input) as? Object else{throw Rejection.bad}
            object=value
        }
        if let routing=local?.routing ?? sharedRouting {
            if local==nil {
                guard object["model"] as? String==LANAccess.alias else{throw Rejection.bad}
                if !header.isImage {
                    object=try ChatHeader.sharedChat(object,model:model,legacyID:nil,meter:&c.meter,one:true)
                }
            }
            let requested=object["model"] ?? (header.route=="/api/show" ? object["name"]:nil)
            guard requested==nil || requested is String else{throw Rejection.bad}
            if header.isImage,header.route != ImageOptions.video,requested as? String==LANAccess.alias,let size=object["size"] as? String {
                object["size"]=ImageOptions.oneSize(size)
            }
            let automatic=requested as? String==LANAccess.alias && header.generation &&
                object["text_model"]==nil && object["image_model"]==nil && object["video_model"]==nil
            let interactive=automatic && header.conversation.flatMap{scheduler?.conversationReply($0)} != nil
            let target:LocalModel
            if header.length==0 {target=routing.current}
            else if interactive {
                // A conversation owns the current model's draft and output directory.
                guard routing.images[routing.current.id]?.supports(object,route:header.route)==true else{throw Rejection.route}
                target=routing.current
            }else {
                let ref=header.route=="/v1/responses" ? object["previous_response_id"]:header.route=="/api/generate" ? object["context"]:nil
                var owner:Owner?
                if automatic,let ref,!(ref is NSNull),!(header.route=="/api/generate" && (ref as? [Any])?.isEmpty==true) {
                    guard let key=Reference(ref,route:header.route) else{throw Rejection.bad}
                    owner=try references.resolve(key,matching:nil)
                }
                if automatic,header.route=="/v1/responses",let input=object["input"] as? [Any] {
                    for case let part as Object in input where part["type"] as? String=="item_reference" {
                        guard let key=ReplyMeter.responseKey(part["id"]) else{throw Rejection.bad}
                        owner=try itemOwners.resolve(.response(key),matching:owner)
                    }
                }
                do {
                    target=try routing.target(requested as? String,route:header.route,body:object,owner:owner?.matches)
                }catch Rejection.route where owner != nil {throw Rejection.continuation}
                if requested as? String==LANAccess.alias,header.generation {
                    let hint=object[header.selector] as? String
                    let defaults=header.isImage ? ["size","steps","strength","seconds"].filter{object[$0]==nil}:[]
                    c.admission=Client.Admission(revision:routing.revision,hint:hint,owner:owner?.matches,defaults:defaults,
                        limit:header.isImage ? nil:routing.contextLimit(target),
                        reasoning:local==nil && !header.isImage ? object["think"] as? Bool:nil)
                }
            }
            object["text_model"]=nil
            let ollama=LocalRouting.ollama(target)
            guard !header.route.hasPrefix("/api/") || ollama,
                  header.length==0 || target.isImage==header.isImage else{throw Rejection.route}
            c.requestedOne=requested==nil ? local?.unified==true:requested as? String==LANAccess.alias
            api=LocalAPI(name:target.name,ollama:ollama,unified:c.requestedOne)
            if header.isImage {
                object["model"]=c.requestedOne ? LANAccess.alias:target.name
                object[header.route==ImageOptions.video ? "video_model":"image_model"]=nil // routing hint, never an engine parameter
            }
            options=routing.images[target.id]
            engineID=target.name
            c.target=target
        }
        guard header.length>0 else{return}
        guard let api else{throw Rejection.route}
        c.meter.chatChoices=header.route=="/v1/chat/completions" ? (object["n"] as? Int ?? 1):nil
        if let options {
            guard header.length<=16*1_048_576 || options.referenceLimit>1 else{throw Rejection.large}
            c.body=try options.payload(object,route:header.route,publicID:api.publicID,engineID:engineID,local:local != nil)
            c.mayWake=true
        }else if local==nil {
            c.body=try ChatHeader.encodeSharedChat(object,upstreamModel:engineID,
                capabilities:c.target?.capabilityLabels ?? [])
            c.mayWake=true
        }else {
            c.requestedOne=api.unified
            (c.body,c.mayWake)=try api.payload(object,route:header.route,model:engineID,meter:&c.meter)
            if stalePreload(c) {throw Rejection.bad}
        }
    }

    // Empty local probes may use the current engine, never restore an old model
    // or API mode after waiting for another request or the engine provider.
    private func stalePreload(_ c:Client)->Bool {
        guard !c.mayWake,c.header?.generation==true,let local,let routing=local.routing else{return false}
        return c.target?.id != routing.current.id || c.requestedOne != local.unified
    }

    private func next() {
        guard let head=waiting.first,listener != nil else{return}
        // A chat can pass a queued One video once. Check the actual candidate
        // against the free slot before spending that turn or changing the queue.
        var index=0
        if head.requestedOne,head.isVideo,!head.deferredForChat {
            index=waiting.prefix(while:{$0.requestedOne && $0.mayWake}).firstIndex(where:{!$0.isImage}) ?? 0
        }
        if let current=active.values.first {
            guard active.count==1,current.scheduled,current.task != nil,
                  let id=current.parallelModel,waiting[index].parallelModel==id else{return}
        }
        if index>0 {head.deferredForChat=true}
        let c=waiting.remove(at:index)
        active[c.id] = c
        if c.mayWake,let scheduler {
            c.scheduled=true
            // Waiting on a video must not use up a text request's shorter deadline.
            c.deadline = min(c.waitLimit,.now() + EngineTimeout.video + 10)
            // A fixed LAN share has no routing target. Match the selected public
            // name across listeners, but never merge a mode change or media job.
            let textModel:String?
            if c.isImage {textModel=nil}
            else if c.requestedOne {textModel=c.target?.id}
            else {textModel="single:"+(c.target?.name ?? local?.name ?? model)}
            reserve(c.id,textModel:textModel,scheduler:scheduler)
        }else {prepare(c)}
    }

    private func reserve(_ id:UUID,textModel:String?,scheduler:EngineScheduler) {
        scheduler.enter(id,textModel:textModel,on:queue) { [weak self] in
            guard let self,let client=self.active[id] else{return}
            self.prepare(client)
        }
    }

    // Validate against the current catalog before changing engines. Only stateless,
    // automatic requests may move to another model or retry a failed launch.
    private func recheck(_ c:Client,retry:Bool,loaded:Bool)throws {
        guard c.mayWake,let admission=c.admission,let original=c.target,let header=c.header,
              var routing=local?.routing ?? sharedRouting else{
            if retry {throw Rejection.unavailable}
            return
        }
        let automatic=admission.hint==nil && admission.owner==nil
        let queued:LocalModel?
        if loaded {
            // A successful load or wake can reveal a smaller window than the catalog advertised.
            guard !c.isImage,admission.hint==nil,routing.isReady,routing.current.id==original.id,
                  let limit=routing.contextLimit(routing.current),limit>0,limit<(admission.limit ?? Int.max) else{return}
            queued=routing.current
        }else if retry {
            guard automatic else{throw Rejection.unavailable}
            c.admission=nil
            queued=nil
        }else {
            guard admission.revision != routing.revision else{return}
            queued=try routing.queuedModel(original,route:header.route)
            if let limit=c.queuedContext,!routing.isReady || routing.current.id != original.id {
                let resolve=routing.contextLimit
                routing.contextLimit={model in
                    let capacity=resolve(model)
                    return model.id==original.id ? min(limit,capacity ?? limit):capacity
                }
            }
        }
        // A switch alone need not decode the same batch of reference images twice.
        if automatic,c.isImage,queued==original {return}
        guard let data=c.body,var body=try JSONSerialization.jsonObject(with:data) as? Object else{throw Rejection.bad}
        for key in admission.defaults {body[key]=nil}
        body["model"]=LANAccess.alias
        body[header.selector]=admission.hint
        if let reasoning=admission.reasoning {body["think"]=reasoning}
        let target=try routing.target(LANAccess.alias,route:header.route,body:body,excluding:retry ? original.id:nil,
                                      owner:admission.owner,queued:queued)
        if target.id != original.id {
            guard automatic else{throw Rejection.route}
            c.queuedContext=nil
            if loaded {c.admission=nil} // The capacity change consumes the single spare launch.
        }else if loaded {return}
        c.admission?.revision=routing.revision
        if !c.isImage {c.admission?.limit=routing.contextLimit(target)}
        body[header.selector]=nil
        if c.isImage {
            guard let options=routing.images[target.id] else{throw Rejection.route}
            guard header.length<=16*1_048_576 || options.referenceLimit>1 else{throw Rejection.large}
            c.body=try options.payload(body,route:header.route,publicID:LANAccess.alias,engineID:target.name,local:local != nil)
        }else if local==nil {
            c.body=try ChatHeader.encodeSharedChat(body,upstreamModel:target.name,capabilities:target.capabilityLabels)
        }else if target.name != original.name {
            body["model"]=target.name
            c.body=try JSONSerialization.data(withJSONObject:body)
        }
        c.target=target
    }

    private func prepare(_ c:Client,retry:Bool=false,loaded:EngineRoute?=nil) {
        guard c.waitLimit > .now() else{expireQueued(c);return}
        guard !stalePreload(c) else{reject(c,.bad);return}
        let prior=c.target?.id
        do {try recheck(c,retry:retry,loaded:loaded != nil)}
        catch {
            let reason=retry ? .unavailable:c.admission?.owner != nil ? .continuation:(error as? Rejection ?? .bad)
            reject(c,reason)
            return
        }
        if prior != c.target?.id,c.scheduled,let scheduler {
            let textModel=c.isImage ? nil:c.target?.id
            if !scheduler.retarget(c.id,textModel:textModel) {
                // A warm peer still owns the old engine. Wait instead of failing the new target.
                scheduler.leave(c.id)
                if c.waitLimit == .distantFuture {c.waitLimit = .now()+scheduler.queueLifetime}
                reserve(c.id,textModel:textModel,scheduler:scheduler)
                return
            }
        }else if let loaded,prior==c.target?.id {forward(c,to:loaded);return}
        c.waitLimit = .distantFuture
        c.renewDeadline()
        let provider:(@MainActor (Bool) async throws -> EngineRoute?)?
        if let routing=local?.routing ?? sharedRouting,let target=c.target {
            let one=c.requestedOne
            provider={mayWake in try await routing.prepare(target,mayWake,one)}
        }else {provider=engine}
        guard let provider else {forward(c,to:initial);return}
        let mayWake=c.mayWake,id=c.id
        c.preparing=Task { @MainActor [weak self] in
            guard !Task.isCancelled else{return}
            let destination:EngineRoute?
            do {destination=try await provider(mayWake)}
            catch is EngineStartFailure {
                guard !Task.isCancelled,let self else{return}
                self.queue.async {
                    guard let client=self.active[id] else{return}
                    self.prepare(client,retry:true)
                }
                return
            }catch {destination=nil}
            guard !Task.isCancelled,let self else{return}
            self.queue.async {
                // The client may have disconnected or lost authorization while the engine woke.
                guard let client=self.active[id] else{return}
                if let destination,client.admission != nil,!client.isImage {
                    self.prepare(client,loaded:destination)
                }else {self.forward(client,to:destination)}
            }
        }
    }

    private func forward(_ c:Client,to destination:EngineRoute?) {
        guard let session,listener != nil else{return}
        c.preparing=nil
        guard !stalePreload(c) else{reject(c,.bad);return}
        let route=c.header!.route
        guard let destination,(1...65535).contains(destination.port),!destination.model.isEmpty else{
            if route=="/api/ps" {sendJSON(c,200,Data(#"{"models":[]}"#.utf8))}
            else {reject(c,c.header!.generation && !c.mayWake ? .bad:.unavailable)}
            return
        }
        if route=="/api/ps",let local,local.unified {
            let item=["name":local.publicID,"model":local.publicID]
            guard let data=try? JSONSerialization.data(withJSONObject:["models":[item]]) else{reject(c,.backend);return}
            sendJSON(c,200,data)
            return
        }
        if let routing=local?.routing ?? sharedRouting,let original=c.target {
            // Loading can fill in the precision or size. Pin usage and continuations to
            // the same revision, without looking up a different source by name.
            let current=routing.current
            let target=current.matchesSource(of:original) && current.usageID==original.usageID ? current:original
            c.target=target
            c.record={ [record=routing.record] count in record(count,target)}
        }
        let effort=destination.effort
        if effort.enabled || (c.requestedOne && effort.unsupported) || destination.model != (c.target?.name ?? initial.model),let data=c.body {
            guard var payload=(try? JSONSerialization.jsonObject(with:data)) as? Object else{reject(c,.bad);return}
            // Loading or waking may replace cached levels with an engine-provided scale.
            if c.requestedOne,!ReasoningPolicy.accepts(ReasoningPolicy.requested(payload),levels:effort.levels) {
                reject(c,.effort);return
            }
            payload["model"]=destination.model
            if let level=effort.apply(to:&payload,route:route,one:c.requestedOne),c.mayWake,let accept=destination.acceptEffort {
                let sentAt=ContinuousClock.now
                c.confirmEffort={Task { @MainActor in accept(level,sentAt) }}
            }
            if route=="/api/show" {payload["name"]=destination.model}
            guard let updated=try? JSONSerialization.data(withJSONObject:payload) else{reject(c,.bad);return}
            c.body=updated
        }
        c.renewDeadline()
        var request = URLRequest(url:URL(string:"http://127.0.0.1:\(destination.port)"+route)!)
        request.timeoutInterval = c.upstreamTimeout
        request.httpMethod = c.body==nil ? "GET":"POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        c.meter.shared=local==nil
        c.meter.acceptsContext=route=="/api/generate"
        let one=c.requestedOne || (local==nil && model==LANAccess.alias)
        if destination.privateID || c.target?.backend == .mistralrs || (one && !c.isImage && c.header!.generation) {
            c.privateBackend=true
            c.meter.publicID=one ? LANAccess.alias : (c.target?.name ?? local?.publicID ?? model)
        }
        if let key=destination.key {
            c.privateBackend=true
            request.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")
        }
        request.httpBody = c.body
        c.body = nil
        if c.scheduled,!c.isImage {scheduler?.ready(c.id)}
        c.started=ProcessInfo.processInfo.systemUptime
        if c.mayWake {updateDevices()}
        c.task = session.dataTask(with: request)
        c.task?.resume()
        next()
    }

    // Responses are close-delimited to support SSE without buffering a whole generation.
    private func begin(_ c: Client, _ code: Int, _ type: String) {
        let title = code == 200 ? "OK" : "Error"
        c.responding = true
        c.output = Data("HTTP/1.1 \(code) \(title)\r\nContent-Type: \(type)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".utf8)
    }

    private func reject(_ c: Client, _ cause: Rejection) {
        var message=cause.message
        if c.isImage {
            if cause == .bad {message=c.isVideo ? "请检查视频参数和模型 ID":"请检查图片参数和模型 ID"}
            if cause == .large {message=c.isVideo ? "视频请求过大":"图片请求过大"}
        }
        let obj = ["error": ["message":message, "type":"request_error"]]
        sendJSON(c, cause.rawValue, (try? JSONSerialization.data(withJSONObject: obj)) ?? Data())
    }

    private func sendJSON(_ c: Client, _ code: Int, _ data: Data) {
        c.received = true
        // A slow reader only needs the response. Don't keep the rejected upload
        // or a second copy of a potentially large image until the socket drains.
        c.body=nil
        c.input=Data()
        begin(c, code, "application/json")
        if c.isImage {c.deadline = .now() + EngineTimeout.writeIdle}
        // Send the small header first so large media can reuse its existing storage.
        if c.isImage && data.count > 65_536 {
            flush(c)
            guard clients[c.socket.fd] === c else {return}
        }
        if c.output.isEmpty {c.output=data} else {c.output.append(data)}
        c.finished = true
        flush(c)
    }

    private func flush(_ c: Client) {
        guard clients[c.socket.fd] === c else { return }
        // Leave space for the HTTP header when flushing a full validated document.
        let textLimit=(c.meter.acceptsContext && c.meter.continuation != nil ? ReplyMeter.generateLimit:ReplyMeter.jsonLimit)+16_384
        if c.output.count > (c.isImage ? c.responseLimit+16_384:textLimit) { drop(c); return }
        while !c.output.isEmpty {
            let n = c.output.withUnsafeBytes { send(c.socket.fd, $0.baseAddress, $0.count, 0) }
            if n < 0 && errno == EINTR { continue }
            if n < 0 && errno == EAGAIN {
                // New upstream tokens must not extend a stalled downstream write.
                if c.writeDeadline == .distantFuture {
                    c.writeDeadline = .now() + (scheduler?.writeIdle ?? EngineTimeout.writeIdle)
                }
                if c.writer == nil {
                    let writer = DispatchSource.makeWriteSource(fileDescriptor: c.socket.fd, queue: queue)
                    c.writer = writer
                    c.socket.watch(writer) { [weak self, weak c] in
                        if let c { self?.flush(c) }
                    }
                }
                return
            }
            guard n > 0 else { drop(c); return }
            c.sentResponse = true
            c.writeDeadline = .distantFuture
            if c.isImage {c.deadline = .now() + EngineTimeout.writeIdle}
            c.output.removeFirst(n)
        }
        c.writer?.cancel()
        c.writer = nil
        if c.finished { drop(c) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }

    private func record(_ count:UsageCount,for c:Client) {
        c.countable=false
        if c.meter.acceptsEffort(count) {c.confirmEffort?()}
        c.confirmEffort=nil
        if let target=c.target,let route=c.header?.route,c.meter.continuation != nil || !c.meter.outputItems.isEmpty {
            let owner=Owner(target)
            if let key=c.meter.continuation {references.remember(route=="/api/generate" ? .tokens(key):.response(key),owner:owner)}
            for key in c.meter.outputItems {itemOwners.remember(.response(key),owner:owner)}
        }
        (c.record ?? onUsage)(count)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let c=active.values.first(where:{$0.task === dataTask}) else { completionHandler(.cancel); return }
        // Keep upstream authentication errors private even for loopback clients.
        guard let status=(response as? HTTPURLResponse)?.statusCode,status==200 || (local != nil && !c.privateBackend) else {
            completionHandler(.cancel)
            reject(c, .backend)
            return
        }
        c.renewDeadline()
        let requestedStream=c.meter.streaming
        let ndjson=local != nil && response.mimeType=="application/x-ndjson"
        c.meter.streaming=ndjson || response.mimeType == "text/event-stream"
        c.meter.native=ndjson || (!c.meter.streaming && c.meter.native)
        c.countable=status==200 && c.header?.generation==true
        c.meter.validateJSON=c.countable && !c.isImage && !c.meter.native && !c.meter.streaming
        if !c.countable || ndjson {c.meter.chatChoices=nil}
        // Some OpenAI-compatible engines return SSE with a missing or JSON content type.
        if c.isImage || (requestedStream && !c.meter.streaming && c.countable) {completionHandler(.allow);return}
        begin(c,status,ndjson ? "application/x-ndjson" : c.meter.streaming ? "text/event-stream" : "application/json")
        completionHandler(.allow)
        if c.meter.streaming || !c.countable {flush(c)}
    }

    // nil means an initial BOM or field name may still be split across reads.
    private static func streamPrefix(_ data:Data)->Bool? {
        let bom=ReplyMeter.utf8BOM
        if data.count<bom.count && bom.starts(with:data) {return nil}
        let text=data.dropFirst(data.starts(with:bom) ? bom.count:0).drop(while:{$0==9 || $0==10 || $0==13 || $0==32})
        if text.first==58 {return true}
        for name in ["data","event","id","retry"] {
            if name.utf8.starts(with:text) {return nil}
            if text.starts(with:name.utf8),let separator=text.dropFirst(name.utf8.count).first {
                return separator==58 || separator==10 || separator==13
            }
        }
        return false
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let c=active.values.first(where:{$0.task === dataTask}),!c.finished else { return }
        c.renewDeadline()
        if c.isImage {
            guard c.input.count+data.count<=c.responseLimit else{reject(c,.backend);return}
            c.input.append(data)
            return
        }
        if !c.responding {
            // Probe a bounded prefix without buffering the first generation.
            let prefix=c.input+data.prefix(512-c.input.count)
            let stream=Self.streamPrefix(prefix)
            if stream==nil && prefix.count<512 {c.input=prefix;return}
            c.meter.streaming=stream ?? false
            begin(c,200,c.meter.streaming ? "text/event-stream":"application/json")
            if !c.input.isEmpty {
                c.output.append(c.meter.receive(c.input))
                c.input=Data()
            }
        }
        let output=c.meter.receive(data)
        if c.meter.invalidDocument && !c.sentResponse {reject(c,.backend);return}
        c.output.append(output)
        if c.meter.holdingJSON || (!c.sentResponse && !c.meter.streaming && output.isEmpty && !c.meter.streamEnded) {return}
        // Clients may disconnect at [DONE] before URLSession sees HTTP EOF.
        if c.countable,let count=c.meter.terminalUsage {record(count,for:c)}
        // A protocol terminator releases the engine even if the HTTP socket stays open.
        if c.meter.streamEnded {c.finished=true}
        flush(c)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let c=active.values.first(where:{$0.task === task}),!c.finished else { return }
        // A partial JSON document must not become a successful reply, even if its prefix parses.
        if error != nil {
            if c.sentResponse {drop(c)} else {reject(c,.backend)}
            return
        }
        if c.isImage {
            guard c.countable,
                  let result=ImageResult(c.input,elapsed:ProcessInfo.processInfo.systemUptime-c.started,video:c.isVideo)
            else{reject(c,.backend);return}
            c.input=Data() // Discard the full worker reply before serializing the validated media.
            guard let body=try? result.publicResponse() else{reject(c,.backend);return}
            (c.record ?? onUsage)(result.usage)
            sendJSON(c,200,body)
            return
        }
        if !c.responding { reject(c, .backend); return }
        let result=c.meter.finish()
        if c.meter.invalidDocument && !c.sentResponse {reject(c,.backend);return}
        if c.meter.emptyLimit {begin(c,422,"application/json")}
        c.output.append(result.tail)
        if c.countable,let count=result.usage {record(count,for:c)}
        c.finished = true
        flush(c)
    }
}
