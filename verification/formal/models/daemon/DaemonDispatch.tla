---- MODULE DaemonDispatch ----
EXTENDS Naturals
CONSTANTS ReplayOnLoss, IgnoreInvalidation, IgnoreWriter
VARIABLES phase, attempts, generation, captured, disk, baseline, retained, overwritten
vars == <<phase, attempts, generation, captured, disk, baseline, retained, overwritten>>

Init == /\ phase="connecting" /\ attempts=0
        /\ generation=0 /\ captured=0 /\ disk=0 /\ baseline=0
        /\ retained=FALSE /\ overwritten=FALSE
Fallback == /\ phase="connecting" /\ phase'="done" /\ attempts'=1
            /\ UNCHANGED <<generation,captured,disk,baseline,retained,overwritten>>
Dispatch == /\ phase="connecting" /\ phase'="sent"
            /\ UNCHANGED <<attempts,generation,captured,disk,baseline,retained,overwritten>>
Begin == /\ phase="sent" /\ phase'="running" /\ attempts'=attempts+1
         /\ captured'=generation /\ baseline'=disk
         /\ UNCHANGED <<generation,disk,retained,overwritten>>
Invalidate == /\ phase="running" /\ generation=0 /\ generation'=1
              /\ UNCHANGED <<phase,attempts,captured,disk,baseline,retained,overwritten>>
ExternalWrite == /\ phase="running" /\ disk=0 /\ disk'=1
                 /\ UNCHANGED <<phase,attempts,generation,captured,baseline,retained,overwritten>>
Commit == /\ phase="running" /\ phase'="responding"
          /\ retained'=(IgnoreInvalidation \/ generation=captured)
          /\ overwritten'=(IgnoreWriter /\ disk#baseline)
          /\ UNCHANGED <<attempts,generation,captured,disk,baseline>>
Disconnect == /\ phase \in {"sent","running","responding"} /\ phase'="done"
              /\ attempts'=IF ReplayOnLoss THEN attempts+1 ELSE attempts
              /\ UNCHANGED <<generation,captured,disk,baseline,retained,overwritten>>
Reply == /\ phase="responding" /\ phase'="done"
         /\ UNCHANGED <<attempts,generation,captured,disk,baseline,retained,overwritten>>
Stay == phase="done" /\ UNCHANGED vars
Next == Fallback \/ Dispatch \/ Begin \/ Invalidate \/ ExternalWrite \/ Commit \/ Disconnect \/ Reply \/ Stay
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"connecting","sent","running","responding","done"}
          /\ attempts \in 0..2 /\ generation \in 0..1 /\ captured \in 0..1
          /\ disk \in 0..1 /\ baseline \in 0..1 /\ retained \in BOOLEAN /\ overwritten \in BOOLEAN
NoReplay == attempts<=1
CurrentGeneration == retained => captured=generation
NoStaleReplacement == ~overwritten
====
