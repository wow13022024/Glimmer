import Foundation

enum EngineTimeout {
    static let generation: TimeInterval = 20 * 60
    static let video: TimeInterval = 31 * 60
    static let control: TimeInterval = 300
    static let writeIdle:TimeInterval = 240
    static let maxJobs=4
    // Three jobs ahead in this relay and one owner on the other listener.
    static let queue:TimeInterval=Double(maxJobs)*(video+10)
}

// Local and LAN listeners share one scheduler after authorization and validation.
// Each listener retains its own sockets, bounded uploads and credentials.
final class EngineScheduler {
    let queueLifetime:TimeInterval
    let writeIdle:TimeInterval
    init(queueLifetime:TimeInterval=EngineTimeout.queue,writeIdle:TimeInterval=EngineTimeout.writeIdle) {
        self.queueLifetime=queueLifetime
        self.writeIdle=writeIdle
    }

    private struct Job {
        let id:UUID
        let textModel:String?
        let queue:DispatchQueue
        let start:@Sendable ()->Void
    }
    private let lock=NSLock()
    private var running=[UUID:(textModel:String?,deadline:DispatchTime)]()
    private var readyText:String?
    private var waiting=[Job]()
    private var conversation:(id:UUID,reply:Task<Void,Never>)?

    // The built-in conversation submits through loopback. Retain its permit
    // through file commit/rollback, but never wait for a different queued chat.
    func trackConversation(_ id:UUID,reply:Task<Void,Never>?) {
        lock.withLock {
            if let reply {conversation=(id,reply)}
            else if conversation?.id==id {conversation=nil}
        }
    }

    func conversationReply(_ id:UUID)->Task<Void,Never>? {
        lock.withLock {conversation?.id==id ? conversation?.reply:nil}
    }

    func enter(_ id:UUID,textModel:String?,on queue:DispatchQueue,start:@escaping @Sendable ()->Void) {
        lock.withLock {
            waiting.append(Job(id:id,textModel:textModel,queue:queue,start:start))
            dispatch()
        }
    }

    // Share the same warm text model. Until preparation finishes there is
    // exactly one owner of a switch. Images and videos always run alone.
    func ready(_ id:UUID) {
        lock.withLock {
            guard let textModel=running[id]?.textModel else{return}
            readyText=textModel
            dispatch()
        }
    }

    // Retain this request's place, but never admit a peer for the failed model.
    func retarget(_ id:UUID,textModel:String?)->Bool {
        lock.withLock {
            guard running.count==1,running[id] != nil,readyText==nil else{return false}
            running[id]?.textModel=textModel
            return true
        }
    }

    // The listeners already have a one-second watchdog. Share only the active
    // stream's idle deadline, without locking for each token or retaining clients.
    func watchdog(_ id:UUID,deadline:DispatchTime,waitLimit:DispatchTime)->DispatchTime {
        lock.withLock {
            if running[id] != nil {
                running[id]?.deadline=deadline
                return deadline
            }
            guard waiting.contains(where:{$0.id==id}) else{return deadline}
            return min(waitLimit,max(deadline,running.values.lazy.map(\.deadline).max() ?? deadline))
        }
    }

    func leave(_ id:UUID) {
        lock.withLock {
            if running.removeValue(forKey:id)==nil {waiting.removeAll{$0.id==id}}
            if running.isEmpty {readyText=nil}
            dispatch()
        }
    }

    // Called with the lock held. Never wait on either listener's serial queue.
    private func dispatch() {
        // Preserve the previous combined local + LAN bound even when both
        // text slots now belong to clients of the same listener.
        while running.count<2,let job=waiting.first {
            guard running.isEmpty || (readyText != nil && readyText==job.textModel) else{return}
            waiting.removeFirst()
            running[job.id] = (job.textModel,.now())
            job.queue.async(execute:job.start)
        }
    }
}
