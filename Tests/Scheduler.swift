// cat macOS/EngineScheduler.swift Tests/Scheduler.swift | swift -
import Foundation

private let scheduler=EngineScheduler()
private let relay=DispatchQueue(label:"scheduler-test")
private let first=UUID(),second=UUID(),clip=UUID(),late=UUID()
private let active=DispatchSemaphore(value:0),shared=DispatchSemaphore(value:0)
private let video=DispatchSemaphore(value:0),after=DispatchSemaphore(value:0)

scheduler.enter(first,textModel:"A",on:relay) {active.signal()}
scheduler.enter(second,textModel:"A",on:relay) {shared.signal()}
relay.sync {}
precondition(active.wait(timeout:.now()) == .success)
precondition(shared.wait(timeout:.now()) == .timedOut)
scheduler.ready(first)
relay.sync {}
precondition(shared.wait(timeout:.now()) == .success)
precondition(!scheduler.retarget(first,textModel:"B"))

// Simulate a long but active stream. Only waiting jobs may borrow the
// current owner's deadline; a stale caller must never keep the engine busy.
scheduler.enter(clip,textModel:nil,on:relay) {video.signal()}
scheduler.enter(late,textModel:"A",on:relay) {after.signal()}
private let now=DispatchTime.now(),limit=now+90
private func deadline(_ id:UUID,_ seconds:TimeInterval)->DispatchTime {
    scheduler.watchdog(id,deadline:now+seconds,waitLimit:limit)
}
precondition(deadline(first,70)==now+70)
precondition(deadline(second,30)==now+30)
precondition(deadline(clip,10)==now+70)
precondition(deadline(first,120)==now+120)
precondition(deadline(clip,10)==limit)
scheduler.leave(first)
precondition(deadline(first,120)==now+120)
precondition(deadline(clip,10)==now+30)
relay.sync {}
precondition(after.wait(timeout:.now()) == .timedOut)
precondition(video.wait(timeout:.now()) == .timedOut)
scheduler.leave(second)
relay.sync {}
precondition(video.wait(timeout:.now()) == .success)
scheduler.ready(first)
scheduler.ready(clip) // A media job cannot become shareable.
relay.sync {}
precondition(after.wait(timeout:.now()) == .timedOut)
for _ in 0..<128 {
    let cancelled=UUID()
    scheduler.enter(cancelled,textModel:nil,on:relay) {preconditionFailure("cancelled client started")}
    scheduler.leave(cancelled)
}
scheduler.leave(clip)
relay.sync {}
precondition(after.wait(timeout:.now()) == .success)
scheduler.leave(late)
// Switching after a failed startup retains the permit, never sharing the new engine with old peers.
scheduler.enter(first,textModel:"A",on:relay) {active.signal()}
scheduler.enter(second,textModel:"A",on:relay) {shared.signal()}
relay.sync {}
precondition(active.wait(timeout:.now()) == .success)
precondition(scheduler.retarget(first,textModel:"B"))
scheduler.ready(first)
relay.sync {}
precondition(shared.wait(timeout:.now()) == .timedOut)
scheduler.leave(first)
relay.sync {}
precondition(shared.wait(timeout:.now()) == .success)
scheduler.leave(second)
// A single shared cap protects the engine even when local and LAN each
// admit a pair of overlapping chats. Cancellations must release both slots.
for _ in 0..<100 {
    let a=UUID(),b=UUID(),c=UUID(),d=UUID()
    let running=DispatchSemaphore(value:0)
    for id in [a,b,c,d] {scheduler.enter(id,textModel:"A",on:relay){running.signal()}}
    scheduler.ready(a)
    relay.sync {}
    precondition(running.wait(timeout:.now()) == .success)
    precondition(running.wait(timeout:.now()) == .success)
    precondition(running.wait(timeout:.now()) == .timedOut)
    scheduler.leave(c)
    scheduler.leave(b)
    relay.sync {}
    precondition(running.wait(timeout:.now()) == .success)
    precondition(running.wait(timeout:.now()) == .timedOut)
    scheduler.leave(a)
    scheduler.leave(d)
}
print("Scheduler merging, cancellation, bounded waits and media serialization OK")
