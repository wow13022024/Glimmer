import Foundation

// Each listener owns its sockets and bounded upload queue. Only its next
// validated One request competes for the engine, never a key or an HTTP body.
final class EngineScheduler {
    private struct Job {
        let id:UUID
        let textModel:String?
        let queue:DispatchQueue
        let start:@Sendable ()->Void
    }
    private let lock=NSLock()
    private var running=Set<UUID>()
    private var readyText:String?
    private var waiting=[Job]()

    func enter(_ id:UUID,textModel:String?,on queue:DispatchQueue,start:@escaping @Sendable ()->Void) {
        lock.withLock {
            waiting.append(Job(id:id,textModel:textModel,queue:queue,start:start))
            dispatch()
        }
    }

    // Share the same warm text model. Until preparation finishes there is
    // exactly one owner of a switch. Images and videos always run alone.
    func ready(_ id:UUID,textModel:String) {
        lock.withLock {
            guard running.contains(id) else{return}
            readyText=textModel
            dispatch()
        }
    }

    func leave(_ id:UUID) {
        lock.withLock {
            if running.remove(id)==nil {waiting.removeAll{$0.id==id}}
            if running.isEmpty {readyText=nil}
            dispatch()
        }
    }

    // Called with the lock held. Never wait on either listener's serial queue.
    private func dispatch() {
        while let job=waiting.first {
            guard running.isEmpty || (readyText != nil && readyText==job.textModel) else{return}
            waiting.removeFirst()
            running.insert(job.id)
            job.queue.async(execute:job.start)
        }
    }
}
