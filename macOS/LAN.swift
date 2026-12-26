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

private enum ShareError: LocalizedError {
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
}
typealias EngineProvider = @MainActor (_ mayWake:Bool) async -> EngineRoute?

// Image input may be vision, reference images for edits, or both. The two
// image flags distinguish generation from an edit-only pipeline.
private func publishedModel(_ id:String,chat:[String]?,vision:Bool,images:[ImageOptions])->Object {
    let generate=images.contains{!$0.requiresInput},edit=images.contains{$0.referenceLimit>0}
    let input=vision || edit ? ["text","image"]:["text"]
    let output=(chat==nil ? []:["text"])+(generate || edit ? ["image"]:[])
    let tools=chat?.contains("工具")==true
    let architecture=["input_modalities":input,"output_modalities":output]
    let capabilities:Object=["input":input,"output":output,"tools":tools,
                             "image_generation":generate,"image_edit":edit]
    return ["id":id,"object":"model","created":0,"owned_by":"glimmer",
            "input_modalities":input,"output_modalities":output,"capabilities":capabilities,
            "architecture":architecture,"supported_parameters":tools ? ["tools"]:[]]
}

// Only public model names cross the wire. Keep the exact catalog identity with
// each accepted request so a later picker change cannot retarget its usage.
struct LocalRouting {
    let current:LocalModel
    let choices:[LocalModel]
    private let imageModels:[LocalModel]
    private let recent:[String]
    var images=[String:ImageOptions]()
    let prepare:@MainActor (String,Bool,Bool) async -> EngineRoute?
    let record:(UsageCount,LocalModel)->Void

    init(current:LocalModel,models:[LocalModel],preferences:UserDefaults,
         prepare:@escaping @MainActor (String,Bool,Bool) async -> EngineRoute?,
         record:@escaping (UsageCount,LocalModel)->Void) {
        self.current=current
        self.prepare=prepare
        self.record=record
        recent=preferences.stringArray(forKey:"recentEngines") ?? []
        // An image and a text model can have the same name without ambiguity.
        let grouped=Dictionary(grouping:models,by:\.isImage).mapValues{Dictionary(grouping:$0,by:\.name)}
        choices=[current]+models.filter {item in
            !item.name.isEmpty && item.name != LANAccess.alias &&
                (item.name != current.name || item.isImage != current.isImage) &&
                grouped[item.isImage]?[item.name]?.count==1
        }
        imageModels=(current.isImage ? [current]:[])+models.filter {
            $0.isImage && !$0.name.isEmpty && $0.id != current.id && $0.name != LANAccess.alias
        }
        for model in choices where model.isImage {
            images[model.id]=ImageOptions(model,preferences:preferences)
        }
    }

    static func ollama(_ model:LocalModel)->Bool {model.backend == .ollama || model.backend == .external}
    func listing(_ ids:[String])->[Object] {
        let groups=Dictionary(grouping:choices,by:\.name)
        let primary=try? target(LANAccess.alias,route:"/v1/chat/completions",body:[:])
        return ids.map {id in
            let one=id==LANAccess.alias,items=one ? choices:groups[id] ?? []
            let text=one ? primary:items.first{!$0.isImage}
            let vision=items.contains{!$0.isImage && $0.capabilityLabels.contains("视觉")}
            return publishedModel(id,chat:text?.capabilityLabels,vision:vision,images:items.compactMap{images[$0.id]})
        }
    }

    private static func hasImage(_ body:Object)->Bool {
        func images(_ item:Object)->Bool {(item["images"] as? [Any])?.isEmpty==false}
        func part(_ item:Object)->Bool {
            item["type"] as? String=="image_url" || item["type"] as? String=="input_image"
        }
        let messages=body["messages"] as? [Object] ?? body["input"] as? [Object] ?? []
        return images(body) || messages.contains{message in
            images(message) || part(message) || (message["content"] as? [Object])?.contains(where:part)==true
        }
    }

    func target(_ id:String?,route:String,body:Object)throws->LocalModel {
        let image=route==ImageOptions.generate || route==ImageOptions.edit
        if let requested=body["image_model"] {
            guard image,let name=requested as? String,name != LANAccess.alias else{throw Rejection.bad}
            let item=try namedImage(name,unique:true)
            if let id,id != LANAccess.alias,try namedImage(id).id != item.id {throw Rejection.bad}
            guard images[item.id]?.supports(body,route:route)==true else{throw Rejection.bad}
            return item
        }
        if id==LANAccess.alias || (image && id==nil) {
            let native=route.hasPrefix("/api/")
            let vision = !image && Self.hasImage(body) && choices.contains {
                !$0.isImage && (!native || Self.ollama($0)) && $0.capabilityLabels.contains("视觉")
            }
            func supports(_ item:LocalModel)->Bool {
                if image {return images[item.id]?.supports(body,route:route)==true}
                return !item.isImage && (!native || Self.ollama(item)) && (!vision || item.capabilityLabels.contains("视觉"))
            }
            if supports(current) {return current}
            let matches=choices.filter(supports)
            for key in recent {
                if let item=matches.first(where:{$0.id==key}) {return item}
            }
            guard let first=matches.first else{throw Rejection.route}
            return first
        }
        guard let id else{return current}
        guard !id.isEmpty else{throw Rejection.route}
        if image {return try namedImage(id)}
        if let exact=choices.first(where:{$0.name==id && !$0.isImage}) {return exact}
        let aliases=choices.filter{Self.ollama($0) && (id+":latest"==$0.name || $0.name+":latest"==id)}
        guard aliases.count==1 else{throw Rejection.route}
        return aliases[0]
    }

    private func namedImage(_ id:String,unique:Bool=false)throws->LocalModel {
        guard id.utf8.count<=1024,!id.hasPrefix("/"),!id.contains("|") else{throw Rejection.route}
        if let exact=choices.first(where:{$0.name==id && $0.isImage}) {
            guard !unique || imageModels.filter({$0.name==id}).count==1 else{throw Rejection.route}
            return exact
        }
        let key=LocalModel.imageKey(id)
        guard !key.isEmpty else{throw Rejection.route}
        let matches=imageModels.filter{$0.matchesImageKey(key)}
        guard matches.count==1,images[matches[0].id] != nil else{throw Rejection.route}
        return matches[0]
    }
}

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
    var activity:DeviceActivity {relay?.activity ?? DeviceActivity()}
    var lastActivity:ContinuousClock.Instant? { relay?.lastActivity }
    func setUnifiedAccess(_ enabled:Bool) { relay?.setUnifiedAccess(enabled) }
    func updateRouting(_ routing:LocalRouting,unified:Bool) {relay?.updateRouting(routing,unified:unified)}
    func updateImage(_ options:ImageOptions) {relay?.updateImage(options)}
    func cancelRequests() {relay?.cancelRequests()}
    func start(host: LANHost, backendPort: Int, model: String, verifier: LANVerifier, upstreamModel:String?=nil, legacyID:String?=nil,
               preferredPort:Int=0, excluding:Int=0, one:Bool=false, upstreamKey:String?=nil, engine:EngineProvider?=nil,image:ImageOptions?=nil,routing:LocalRouting?=nil,
               capabilities:[String]=[],onDevices:@escaping (DeviceActivity)->Void = {_ in},
               onUsage: @escaping (UsageCount) -> Void = {_ in}, onLoss: @escaping () -> Void) throws -> LANAccess {
        stop()
        guard host.available, host.accepts(host.ip), (1...65535).contains(backendPort), !model.isEmpty else {
            throw ShareError.network
        }
        let next = LANRelay(host: host, port: backendPort, model: model, verifier: verifier, upstreamModel:upstreamModel,legacyID:legacyID,
                            upstreamKey:upstreamKey, engine:engine,image:image,capabilities:capabilities,onDevices:onDevices,onUsage:onUsage)
        if one,model==LANAccess.alias,let routing {next.updateRouting(routing,unified:true)}
        let access = try next.listen(preferredPort,onLoss,excluding:excluding,one:one)
        relay = next
        return access
    }
    // This listener is always bound to loopback. LAN access still requires a verifier.
    func startLocal(port:Int,backendPort:Int,name:String,model:String,ollama:Bool,upstreamKey:String?=nil,
                    unified:Bool=false,engine:EngineProvider?=nil,image:ImageOptions?=nil,routing:LocalRouting?=nil,
                    capabilities:[String]=[],onDevices:@escaping (DeviceActivity)->Void = {_ in},
                    onUsage:@escaping (UsageCount)->Void) throws {
        stop()
        guard (1024...65535).contains(port),routing != nil || port != backendPort else {throw ShareError.listener}
        let loopback=LANHost(ip:"127.0.0.1",mask:"255.0.0.0",interface:"lo0")
        let next=LANRelay(host:loopback,port:backendPort,model:model,verifier:LANVerifier(UUID().uuidString),
                          local:LocalAPI(name:name,ollama:ollama,unified:unified,routing:routing),upstreamKey:upstreamKey,engine:engine,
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
    init?(_ fd: Int32) {
        guard fd >= 0 else { return nil }
        var yes: Int32 = 1
        guard fcntl(fd, F_SETFL, O_NONBLOCK) != -1, fcntl(fd, F_SETFD, FD_CLOEXEC) != -1,
              setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, 4) == 0 else {
            close(fd)
            return nil
        }
        self.fd = fd
    }
    deinit { close(fd) }
    // A dispatch source must keep its descriptor alive until cancellation completes.
    func watch(_ source: DispatchSourceProtocol, _ action: @escaping () -> Void) {
        source.setCancelHandler { [self] in withExtendedLifetime(self) {} }
        source.setEventHandler(handler: action)
        source.resume()
    }
}

enum EngineTimeout {
    static let generation: TimeInterval = 20 * 60
    static let control: TimeInterval = 300
}

private final class Client {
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
    var requestedOne=false
    var isImage:Bool {header?.isImage==true}
    var record:((UsageCount)->Void)?
    var privateBackend=false
    var countable=false
    var started:TimeInterval=0
    var received = false
    var responding = false
    var finished = false
    var deadline = DispatchTime.now() + 15
    var upstreamTimeout: TimeInterval {
        header?.generation == true ? EngineTimeout.generation : EngineTimeout.control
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
        let models=routing.choices.filter{!native || LocalRouting.ollama($0)}
        guard !models.isEmpty else{return []}
        var seen:Set<String>=[LANAccess.alias]
        let names=models.map(\.name).filter{seen.insert($0).inserted}
        return unified ? [LANAccess.alias]+names:names+[LANAccess.alias]
    }

    func payload(_ input:Object,route:String,model:String,meter:inout ReplyMeter)throws->(Data,Bool) {
        var body=input
        if unified {
            let id=body["model"] ?? (route=="/api/show" ? body["name"]:nil)
            guard id as? String == LANAccess.alias,
                  !route.hasPrefix("/api/") || body["name"]==nil || body["name"] as? String == LANAccess.alias
            else{throw Rejection.route}
        } else {
            let requested=body["model"] ?? body["name"] ?? name
            guard let id=requested as? String,id==model || id==name ||
                (ollama && (id+":latest"==name || name+":latest"==id)),
                !route.hasPrefix("/api/") || body["name"]==nil || body["name"] as? String==id else{throw Rejection.route}
        }
        body["model"]=model
        if route=="/api/show" {body["name"]=model}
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
        return (try JSONSerialization.data(withJSONObject:body),Self.canActivate(input,route:route))
    }

    private static func canActivate(_ body:Object,route:String)->Bool {
        guard body["model"] is String else{return false}
        if let stream=body["stream"],CFGetTypeID(stream as CFTypeRef) != CFBooleanGetTypeID() {return false}
        func text(_ value:Any?)->Bool {
            (value as? String)?.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty==false
        }
        func input(_ value:Any?)->Bool {text(value) || (value as? [Any])?.isEmpty==false}
        switch route {
        case "/v1/chat/completions","/chat/completions","/api/chat":
            guard let messages=body["messages"] as? [Object],!messages.isEmpty else{return false}
            return messages.allSatisfy { message in
                text(message["role"]) && (input(message["content"]) ||
                    (message["role"] as? String=="assistant" && (message["tool_calls"] as? [Object])?.isEmpty==false))
            }
        case "/v1/completions","/completions","/api/generate":
            return input(body["prompt"])
        case "/v1/responses":
            return input(body["input"]) || text((body["prompt"] as? Object)?["id"])
        default:return false
        }
    }
}

private struct ChatHeader {
    let route:String
    let multipartType:String?
    var isImage:Bool {route==ImageOptions.generate || route==ImageOptions.edit}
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
        let route=local != nil && ["/responses","/images/generations","/images/edits"].contains(path) ? "/v1"+path:path
        let list=get && route=="/v1/models"
        let imageCall=request[0]=="POST" && [ImageOptions.generate,ImageOptions.edit].contains(route)
        let chat=request[0]=="POST" && route=="/v1/chat/completions"
        if let local {
            guard headers["origin"]==nil,let host=headers["host"]?.split(separator:":").first,
                  ["127.0.0.1","localhost"].contains(host) else{throw Rejection.unauthorized}
            let ollama = !local.tags.isEmpty
            let info=["/health","/v1/models"]+(ollama ? ["/api/tags","/api/version","/api/ps"]:[])
            let calls=["/v1/chat/completions","/v1/completions","/v1/responses","/chat/completions","/completions"] +
                (ollama ? ["/api/chat","/api/generate","/api/show"]:[])
            let textCall=request[0]=="POST" && calls.contains(route)
            guard (get && info.contains(route)) || (local.routing != nil ? imageCall || textCall : (image != nil ? imageCall:textCall)) else{throw Rejection.route}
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
        return ChatHeader(route:route,multipartType:multipartType,length:length,list:list)
    }

    private typealias JSON = [String: Any]

    // Only local schema references are needed for a client-side function.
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

    private static func message(_ item: JSON,vision:Bool) throws -> JSON {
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
            if let calls = item["tool_calls"] as? [JSON] {
                guard calls.count <= 256 else { throw Rejection.bad }
                result["tool_calls"] = try calls.map { try function($0, call:true) }
            }
        }
        if let text = item["content"] as? String { result["content"] = text }
        else if let parts = item["content"] as? [JSON], !parts.isEmpty {
            if vision,role=="user",parts.contains(where:{$0["type"] as? String=="image_url"}) {
                result["content"]=try parts.map { part -> JSON in
                    if part["type"] as? String=="text",let text=part["text"] as? String {
                        return ["type":"text","text":text]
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
        } else if result["tool_calls"] != nil { result["content"] = "" }
        else { throw Rejection.bad }
        return result
    }

    static func payload(_ obj:Object, model: String, legacyID:String?, upstreamModel:String, meter: inout ReplyMeter,vision:Bool=false) throws -> Data {
        guard let id=obj["model"] as? String,id==model || id==legacyID,let messages = obj["messages"] as? [JSON],
              (1...4096).contains(messages.count),
              Set(obj.keys).isDisjoint(with: ["images","files","image_url","audio","input_audio","video_url","attachments","web_search_options"])
        else { throw Rejection.bad }
        // Never hand a remote URL, arbitrary header or model management option to the local engine.
        var clean: JSON = ["model":upstreamModel, "messages":try messages.map{try message($0,vision:vision)}]
        for key in ["stream","parallel_tool_calls"] {
            if let flag = obj[key] as? Bool { clean[key] = flag }
        }
        for key in ["temperature","top_p","frequency_penalty","presence_penalty"] {
            if let number = obj[key] as? Double { clean[key] = number }
        }
        for key in ["max_tokens","max_completion_tokens"] {
            if let tokens = obj[key] as? Int {
                guard (1...131072).contains(tokens) else { throw Rejection.bad }
                clean[key] = tokens
            }
        }
        if let stop = obj["stop"] as? String { clean["stop"] = stop }
        if let stop = obj["stop"] as? [String], stop.count <= 16 { clean["stop"] = stop }
        if let effort = obj["reasoning_effort"] as? String { clean["reasoning_effort"] = effort }
        if let tools = obj["tools"], !(tools is NSNull) {
            guard let functions = tools as? [JSON], functions.count <= 256 else { throw Rejection.bad }
            clean["tools"] = try functions.map { try function($0) }
        }
        if let choice = obj["tool_choice"] as? JSON { clean["tool_choice"] = try function(choice) }
        if let choice = obj["tool_choice"] as? String, ["auto","none","required"].contains(choice) {
            clean["tool_choice"] = choice
        }
        if clean["stream"] as? Bool == true {
            meter.includeUsage = (obj["stream_options"] as? JSON)?["include_usage"] as? Bool == true
            clean["stream_options"] = ["include_usage":true]
        }
        return try JSONSerialization.data(withJSONObject: clean)
    }
}

private enum Rejection: Int, Error {
    case bad = 400, unauthorized = 401, route = 404, large = 413, busy = 429, backend = 502, unavailable = 503
    var message: String {
        switch self {
        case .busy: return "排队已满，请稍后再试。"
        case .bad: return "请检查模型、请求参数和输入内容。"
        case .route: return "不支持该接口。"
        case .unauthorized: return "请提供有效的访问密钥。"
        case .large: return "请求过大，请缩短对话或减小图片。"
        case .backend: return "本机模型未完成请求。"
        case .unavailable: return "本机模型暂不可用，请稍后重试。"
        }
    }
}

private final class LANRelay: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let host: LANHost
    private var local:LocalAPI?
    // Never use the loopback authorization path for a network request.
    private var sharedRouting:LocalRouting?
    let model: String
    private let legacyID:String?
    private let initial:EngineRoute
    private let engine:EngineProvider?
    private var image:ImageOptions?
    private let capabilities:[String]
    private var preparing:Task<Void,Never>?
    private var lastCompletion:ContinuousClock.Instant?
    private var verifier: LANVerifier
    private let queue = DispatchQueue(label: "local.mooebing.glimmer.share")
    private var listener: DispatchSourceRead?
    private var timer: DispatchSourceTimer?
    private var clients = [Int32: Client]()
    private var devices=DeviceActivity()
    private let onDevices:(DeviceActivity)->Void
    private var waiting = [Client]()
    private var active: Client?
    private var task: URLSessionDataTask?
    private var session: URLSession?

    private let onUsage:(UsageCount)->Void
    init(host: LANHost, port: Int, model: String, verifier: LANVerifier, local:LocalAPI?=nil, upstreamModel:String?=nil,legacyID:String?=nil,
         upstreamKey:String?, engine:EngineProvider?, image:ImageOptions?, capabilities:[String],
         onDevices:@escaping (DeviceActivity)->Void = {_ in}, onUsage:@escaping (UsageCount)->Void) {
        self.initial=EngineRoute(port:port,model:upstreamModel ?? model,key:upstreamKey)
        self.legacyID=legacyID
        self.engine=engine
        self.image=image
        self.capabilities=capabilities
        self.onDevices=onDevices
        self.onUsage=onUsage
        self.local=local
        self.host = host
        self.model = model
        self.verifier = verifier
    }

    func listen(_ preferredPort:Int,_ onLoss: @escaping () -> Void,excluding:Int=0,one:Bool=false) throws -> LANAccess {
        try queue.sync {
            guard let socket = LANSocket(Darwin.socket(AF_INET, SOCK_STREAM, 0)) else { throw ShareError.listener }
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
            timer.schedule(deadline: .now() + 1, repeating: 1)
            timer.setEventHandler { [weak self] in
                guard let self, listener != nil else { return }
                guard local != nil || host.available else { shutdownRelay(); onLoss(); return }
                for c in clients.values where c.deadline <= .now() { drop(c) }
            }
            timer.resume()
            return LANAccess(url: "http://\(host.ip):\(bound)/v1", verifier: verifier, model: model)
        }
    }

    var hasRequests:Bool { queue.sync { !clients.isEmpty } }
    var activity:DeviceActivity {queue.sync {devices}}
    var lastActivity:ContinuousClock.Instant? { queue.sync { lastCompletion } }
    func updateRouting(_ routing:LocalRouting,unified:Bool) {
        queue.sync {
            // Requests in this queue already have their own target and mode.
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
    func stop() { queue.sync { shutdownRelay() } }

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
        clients[descriptor] = client
        socket.watch(client.reader) { [weak self, weak client] in
            if let client { self?.read(client) }
        }
    }

    private func drop(_ c: Client) {
        guard clients[c.socket.fd] === c else { return }
        clients.removeValue(forKey: c.socket.fd)
        if c.countsAsDevice {updateDevices()}
        c.reader.cancel()
        c.writer?.cancel()
        shutdown(c.socket.fd, SHUT_RDWR)
        waiting.removeAll { $0 === c }
        if active === c {
            if c.mayWake {lastCompletion = .now}
            preparing?.cancel()
            preparing=nil
            task?.cancel()
            task = nil
            active = nil
            next()
        }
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
                c.header = try ChatHeader.parse(c.input[..<end.lowerBound], verifier: verifier, local:local,image:image,sharedOne:sharedRouting != nil)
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
                let items:[Object]
                if let local,let routing=local.routing {items=routing.listing(local.ids)}
                else if let sharedRouting {items=sharedRouting.listing([LANAccess.alias])}
                else {
                    let vision=local != nil && image==nil && capabilities.contains("视觉")
                    items=[publishedModel(local?.publicID ?? model,chat:image==nil ? capabilities:nil,
                                          vision:vision,images:image.map{[$0]} ?? [])]
                }
                let data = try JSONSerialization.data(withJSONObject: ["object":"list", "data":items])
                if local==nil {c.countsAsDevice=true;updateDevices()}
                sendJSON(c, 200, data)
                return
            }
            guard waiting.count < 3 else { throw Rejection.busy }
            if local != nil || sharedRouting != nil {
                try readRouted(c,header)
            }else if let image {
                c.body=try image.payload(c.input,route:header.route,publicID:model,engineID:initial.model)
                c.mayWake=true
            }else{
                guard let obj=try JSONSerialization.jsonObject(with:c.input) as? Object else{throw Rejection.bad}
                c.body = try ChatHeader.payload(obj, model:model, legacyID:legacyID, upstreamModel:initial.model, meter:&c.meter)
                c.mayWake=true
            }
            if c.mayWake {c.countsAsDevice=true;updateDevices()}
            c.input = Data()
            c.deadline = .now() + (c.mayWake ? EngineTimeout.generation:300)
            waiting.append(c)
            next()
        } catch { reject(c, error as? Rejection ?? .bad) }
    }

    private func readRouted(_ c:Client,_ header:ChatHeader)throws {
        var api=local,options=image,engineID=initial.model
        var object=Object()
        if let contentType=header.multipartType {
            object=try ImageOptions.multipart(c.input,contentType:contentType)
        }else if header.length>0 {
            guard let value=try JSONSerialization.jsonObject(with:c.input) as? Object else{throw Rejection.bad}
            object=value
        }
        if let routing=local?.routing ?? sharedRouting {
            if local==nil {
                guard object["model"] as? String==LANAccess.alias else{throw Rejection.route}
            }
            let requested=object["model"] ?? (header.route=="/api/show" ? object["name"]:nil)
            guard requested==nil || requested is String else{throw Rejection.bad}
            if header.isImage,requested as? String==LANAccess.alias,let size=object["size"] as? String {
                object["size"]=ImageOptions.oneSize(size)
            }
            let target=header.length==0 ? routing.current : try routing.target(requested as? String,route:header.route,body:object)
            let ollama=LocalRouting.ollama(target)
            guard !header.route.hasPrefix("/api/") || ollama,
                  header.length==0 || target.isImage==header.isImage else{throw Rejection.route}
            c.requestedOne=requested==nil ? local?.unified==true:requested as? String==LANAccess.alias
            api=LocalAPI(name:target.name,ollama:ollama,unified:c.requestedOne)
            if header.isImage {
                object["model"]=c.requestedOne ? LANAccess.alias:target.name
                object["image_model"]=nil // routing hint, never an engine parameter
            }
            options=routing.images[target.id]
            engineID=target.name
            c.target=target
            c.record={ [record=routing.record] count in record(count,target)}
        }
        guard header.length>0 else{return}
        guard let api else{throw Rejection.route}
        if let options {
            guard header.length<=16*1_048_576 || options.referenceLimit>1 else{throw Rejection.large}
            c.body=try options.payload(object,route:header.route,publicID:api.publicID,engineID:engineID,local:local != nil)
            c.mayWake=true
        }else if local==nil {
            c.body=try ChatHeader.payload(object,model:model,legacyID:nil,upstreamModel:engineID,meter:&c.meter,
                vision:c.target?.capabilityLabels.contains("视觉")==true)
            c.mayWake=true
        }else if let local {
            (c.body,c.mayWake)=try api.payload(object,route:header.route,model:engineID,meter:&c.meter)
            if let routing=local.routing,header.generation,!c.mayWake,
               c.target?.id != routing.current.id || c.requestedOne != local.unified {throw Rejection.bad}
        }
    }

    private func next() {
        guard active == nil, !waiting.isEmpty, listener != nil else { return }
        let c = waiting.removeFirst()
        active = c
        c.renewDeadline()
        let provider:EngineProvider?
        if let routing=local?.routing ?? sharedRouting,let target=c.target {
            let one=c.requestedOne
            provider={mayWake in await routing.prepare(target.id,mayWake,one)}
        }else {provider=engine}
        guard let provider else {forward(c,to:initial);return}
        let mayWake=c.mayWake,id=c.id
        preparing=Task { @MainActor [weak self] in
            guard !Task.isCancelled else{return}
            let destination=await provider(mayWake)
            guard !Task.isCancelled,let self else{return}
            self.queue.async {
                // The client may have disconnected or lost authorization while the engine woke.
                guard let client=self.active,client.id==id else{return}
                self.forward(client,to:destination)
            }
        }
    }

    private func forward(_ c:Client,to destination:EngineRoute?) {
        guard let session,listener != nil else{return}
        preparing=nil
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
        if destination.model != (c.target?.name ?? initial.model),let data=c.body {
            guard var payload=(try? JSONSerialization.jsonObject(with:data)) as? [String:Any] else{reject(c,.bad);return}
            payload["model"]=destination.model
            if route=="/api/show" {payload["name"]=destination.model}
            guard let updated=try? JSONSerialization.data(withJSONObject:payload) else{reject(c,.bad);return}
            c.body=updated
        }
        c.renewDeadline()
        let path=["/chat/completions","/completions"].contains(route) ? "/v1"+route:route
        var request = URLRequest(url:URL(string:"http://127.0.0.1:\(destination.port)"+path)!)
        request.timeoutInterval = c.upstreamTimeout
        request.httpMethod = c.body==nil ? "GET":"POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if destination.privateID || c.target?.backend == .mistralrs || (sharedRouting != nil && !c.isImage) {
            c.privateBackend=true
            c.meter.publicID=c.requestedOne ? LANAccess.alias : (c.target?.name ?? local?.publicID ?? model)
        }
        if let key=destination.key {
            c.privateBackend=true
            request.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")
        }
        request.httpBody = c.body
        c.body = nil
        c.started=ProcessInfo.processInfo.systemUptime
        if c.mayWake {updateDevices()}
        task = session.dataTask(with: request)
        task?.resume()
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
            if cause == .bad {message="请检查图片参数和模型 ID"}
            if cause == .large {message="图片请求过大"}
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
        c.output.append(data)
        c.finished = true
        flush(c)
    }

    private func flush(_ c: Client) {
        guard clients[c.socket.fd] === c else { return }
        if c.output.count > (c.isImage ? ImageResult.maxResponse+16_384:4_194_304) { drop(c); return }
        while !c.output.isEmpty {
            let n = c.output.withUnsafeBytes { send(c.socket.fd, $0.baseAddress, $0.count, 0) }
            if n < 0 && errno == EINTR { continue }
            if n < 0 && errno == EAGAIN {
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
            c.output.removeFirst(n)
        }
        c.writer?.cancel()
        c.writer = nil
        if c.finished { drop(c) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard task === dataTask, let c = active else { completionHandler(.cancel); return }
        // Keep upstream authentication errors private even for loopback clients.
        guard let status=(response as? HTTPURLResponse)?.statusCode,status==200 || (local != nil && !c.privateBackend) else {
            completionHandler(.cancel)
            reject(c, .backend)
            return
        }
        c.renewDeadline()
        let ndjson=local != nil && response.mimeType=="application/x-ndjson"
        c.meter.streaming=ndjson || response.mimeType == "text/event-stream"
        c.meter.native=ndjson || (!c.meter.streaming && (c.header?.route=="/api/chat" || c.header?.route=="/api/generate"))
        c.countable=status==200 && c.header?.generation==true
        if c.isImage {completionHandler(.allow);return}
        begin(c,status,ndjson ? "application/x-ndjson" : c.meter.streaming ? "text/event-stream" : "application/json")
        completionHandler(.allow)
        flush(c)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard task === dataTask, let c = active, !c.finished else { return }
        c.renewDeadline()
        if c.isImage {
            guard c.input.count+data.count<=ImageResult.maxResponse else{reject(c,.backend);return}
            c.input.append(data)
            return
        }
        c.output.append(c.meter.receive(data))
        // Clients may disconnect at [DONE] before URLSession sees HTTP EOF.
        if c.countable,let count=c.meter.terminalUsage {
            c.countable=false
            (c.record ?? onUsage)(count)
        }
        flush(c)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard self.task === task, let c = active, !c.finished else { return }
        if c.isImage {
            guard error==nil,c.countable,
                  let result=ImageResult(c.input,elapsed:ProcessInfo.processInfo.systemUptime-c.started)
            else{reject(c,.backend);return}
            (c.record ?? onUsage)(result.usage)
            sendJSON(c,200,c.input)
            return
        }
        if !c.responding { reject(c, .backend); return }
        let result=c.meter.finish()
        c.output.append(result.tail)
        if error==nil,c.countable,let count=result.usage { (c.record ?? onUsage)(count) }
        c.finished = true
        flush(c)
    }
}
