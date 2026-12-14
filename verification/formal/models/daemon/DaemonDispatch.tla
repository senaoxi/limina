---- MODULE DaemonDispatch ----
EXTENDS Naturals
CONSTANTS ReplayOnLoss, IgnoreInvalidation, IgnoreWriter,
          KeepCancelled, IgnoreParent, ReleaseOnEvict
VARIABLES phase, attempts, generation, captured, disk, baseline, retained,
          overwritten, cancelled, staleDelta, charged
versions == <<generation,captured,disk,baseline>>
verdicts == <<retained,overwritten,cancelled,staleDelta,charged>>
vars == <<phase, attempts, versions, verdicts>>

Init == /\ phase="connecting" /\ attempts=0
        /\ generation=0 /\ captured=0 /\ disk=0 /\ baseline=0
        /\ retained=FALSE /\ overwritten=FALSE /\ cancelled=FALSE
        /\ staleDelta=FALSE /\ charged=FALSE
Fallback == /\ phase="connecting" /\ phase'="done" /\ attempts'=1
            /\ UNCHANGED <<versions,verdicts>>
Dispatch == /\ phase="connecting" /\ phase'="sent"
            /\ UNCHANGED <<attempts,versions,verdicts>>
Begin == /\ phase="sent" /\ phase'="running" /\ attempts'=attempts+1
         /\ captured'=generation /\ baseline'=disk
         /\ UNCHANGED <<generation,disk,verdicts>>
Invalidate == /\ phase \in {"running","staged"} /\ generation=0 /\ generation'=1
              /\ UNCHANGED <<phase,attempts,captured,disk,baseline,verdicts>>
ExternalWrite == /\ phase \in {"running","staged","delta"} /\ disk=0 /\ disk'=1
                 /\ UNCHANGED <<phase,attempts,generation,captured,baseline,verdicts>>
Stage == /\ phase="running" /\ phase'="staged"
         /\ UNCHANGED <<attempts,versions,verdicts>>
Cancel == /\ phase="staged" /\ ~cancelled /\ cancelled'=TRUE
          /\ UNCHANGED <<phase,attempts,versions,retained,overwritten,staleDelta,charged>>
Eligible == (IgnoreInvalidation \/ generation=captured) /\ (~cancelled \/ KeepCancelled)
Commit == /\ phase="staged" /\ phase'="responding"
          /\ retained'=(Eligible /\ disk=baseline)
          /\ overwritten'=(IgnoreWriter /\ ~cancelled /\ disk#baseline)
          /\ UNCHANGED <<attempts,versions,cancelled,staleDelta,charged>>
Remember == /\ phase="staged" /\ phase'="delta"
            /\ retained'=(Eligible /\ disk=baseline)
            /\ UNCHANGED <<attempts,versions,overwritten,cancelled,staleDelta,charged>>
Reopen == /\ phase="delta" /\ phase'="responding"
          /\ staleDelta'=(retained /\ IgnoreParent /\ disk#baseline)
          /\ UNCHANGED <<attempts,versions,retained,overwritten,cancelled,charged>>
Borrow == /\ phase="responding" /\ retained /\ disk=baseline
          /\ phase'="reading" /\ charged'=TRUE
          /\ UNCHANGED <<attempts,versions,retained,overwritten,cancelled,staleDelta>>
Evict == /\ phase="reading" /\ phase'="evicted" /\ charged'=~ReleaseOnEvict
         /\ UNCHANGED <<attempts,versions,retained,overwritten,cancelled,staleDelta>>
Release == /\ phase \in {"reading","evicted"} /\ phase'="done" /\ charged'=FALSE
           /\ UNCHANGED <<attempts,versions,retained,overwritten,cancelled,staleDelta>>
Disconnect == /\ phase \in {"sent","running","staged","responding"} /\ phase'="done"
              /\ attempts'=IF ReplayOnLoss THEN attempts+1 ELSE attempts
              /\ UNCHANGED <<versions,verdicts>>
Reply == /\ phase="responding" /\ phase'="done"
         /\ UNCHANGED <<attempts,versions,verdicts>>
Stay == phase="done" /\ UNCHANGED vars
Next == Fallback \/ Dispatch \/ Begin \/ Invalidate \/ ExternalWrite
        \/ Stage \/ Cancel \/ Commit \/ Remember \/ Reopen
        \/ Borrow \/ Evict \/ Release \/ Disconnect \/ Reply \/ Stay
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"connecting","sent","running","staged","delta",
                        "responding","reading","evicted","done"}
          /\ attempts \in 0..2 /\ generation \in 0..1 /\ captured \in 0..1
          /\ disk \in 0..1 /\ baseline \in 0..1 /\ retained \in BOOLEAN
          /\ overwritten \in BOOLEAN /\ staleDelta \in BOOLEAN
          /\ cancelled \in BOOLEAN /\ charged \in BOOLEAN
NoReplay == attempts<=1
CurrentGeneration == retained => captured=generation
NoStaleReplacement == ~overwritten
DiscardCancelled == cancelled => ~retained
CurrentParent == ~staleDelta
ReaderCharge == charged = (phase \in {"reading","evicted"})
====
