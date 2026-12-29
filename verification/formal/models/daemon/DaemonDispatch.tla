---- MODULE DaemonDispatch ----
EXTENDS Naturals
CONSTANTS TrustJournal, ReplayOnLoss, IgnoreInvalidation, IgnoreWriter,
          KeepCancelled, IgnoreParent, ReleaseOnEvict, ReleaseAfterPrepare, FactFault
VARIABLES phase, attempts, pendingSave, generation, captured, disk, baseline, retained,
          overwritten, cancelled, staleDelta, charged, waiter, pending, cursor, validation
versions == <<pendingSave,generation,captured,disk,baseline>>
verdicts == <<retained,overwritten,cancelled,staleDelta,charged>>
command == <<phase, attempts, versions, verdicts>>
vars == <<command,waiter,pending,cursor,validation>>
Obligations == 2

Init == /\ waiter="absent"
        /\ phase="connecting" /\ attempts=0
        /\ pendingSave=FALSE /\ generation=1 /\ captured=0 /\ disk=0 /\ baseline=0
        /\ pending=Obligations /\ cursor=0 /\ validation="reading"
        /\ retained=FALSE /\ overwritten=FALSE /\ cancelled=FALSE
        /\ staleDelta=FALSE /\ charged=FALSE
Fallback == /\ phase="connecting" /\ phase'="done" /\ attempts'=1
            /\ UNCHANGED <<versions,verdicts>>
Dispatch == /\ phase="connecting" /\ phase'="sent"
            /\ UNCHANGED <<attempts,versions,verdicts>>
SaveBeforeBind == /\ phase="sent" /\ pendingSave=FALSE /\ pendingSave'=TRUE
                  /\ UNCHANGED <<phase,attempts,generation,captured,disk,baseline,verdicts>>
Begin == /\ phase="sent" /\ phase'="running"
         /\ pendingSave'=(TrustJournal /\ pendingSave)
         /\ captured'=generation /\ baseline'=disk
         /\ UNCHANGED <<attempts,generation,disk,verdicts>>
Invalidate == /\ phase \in {"running","staged"} /\ generation=1 /\ generation'=2
              /\ UNCHANGED <<phase,attempts,pendingSave,captured,disk,baseline,verdicts>>
ExternalWrite == /\ phase \in {"running","staged","delta"} /\ disk=0 /\ disk'=1
                 /\ UNCHANGED <<phase,attempts,pendingSave,generation,captured,baseline,verdicts>>
Stage == /\ phase="running" /\ phase'="staged"
         /\ UNCHANGED <<attempts,versions,verdicts>>
Cancel == /\ phase="staged" /\ ~cancelled /\ cancelled'=TRUE
          /\ UNCHANGED <<phase,attempts,versions,retained,overwritten,staleDelta,charged>>
\* The adapter checks ordered batches. Its remaining count decreases only
\* after the next input is delivered. A missing batch leaves work pending.
Resolve == /\ phase="staged" /\ ~cancelled /\ validation="reading" /\ pending>0
           /\ pending'=pending-1 /\ UNCHANGED <<command,waiter,cursor,validation>>
\* Consume the right to complete before awaiting validation. The same fact set
\* cannot start another completion while suspended or after validation.
BeginValidation == /\ phase \in {"staged","responding"} /\ ~cancelled
                   /\ pending=0 \/ FactFault="partial"
                   /\ (phase="staged" /\ validation="reading")
                      \/ (FactFault="repeat" /\ validation \in {"validating","consumed"})
                   /\ validation'=IF validation="reading" THEN "validating" ELSE "repeated"
                   /\ UNCHANGED <<command,waiter,pending,cursor>>
EndValidation == /\ phase="staged" /\ validation="validating" /\ validation'="consumed"
                 /\ UNCHANGED <<command,waiter,pending,cursor>>
Eligible == /\ IgnoreInvalidation \/ generation=captured
            /\ ~cancelled \/ KeepCancelled
Commit == /\ phase="staged" /\ validation="consumed" /\ phase'="responding" /\ attempts'=attempts+1
          /\ retained'=(Eligible /\ disk=baseline)
          /\ overwritten'=(IgnoreWriter /\ ~cancelled /\ disk#baseline)
          /\ UNCHANGED <<versions,cancelled,staleDelta,charged>>
Remember == /\ phase="staged" /\ validation="consumed" /\ phase'="delta"
            /\ retained'=(Eligible /\ disk=baseline)
            /\ UNCHANGED <<attempts,versions,overwritten,cancelled,staleDelta,charged>>
Reopen == /\ phase="delta" /\ phase'="responding" /\ attempts'=attempts+1
          /\ staleDelta'=(retained /\ IgnoreParent /\ disk#baseline)
          /\ UNCHANGED <<versions,retained,overwritten,cancelled,charged>>
Borrow == /\ phase="responding" /\ retained /\ disk=baseline
          /\ phase'="reading" /\ charged'=TRUE
          /\ UNCHANGED <<attempts,versions,retained,overwritten,cancelled,staleDelta>>
Evict == /\ phase="reading" /\ phase'="evicted" /\ charged'=~ReleaseOnEvict
         /\ UNCHANGED <<attempts,versions,retained,overwritten,cancelled,staleDelta>>
Release == /\ phase \in {"reading","evicted"} /\ phase'="done" /\ charged'=FALSE
           /\ UNCHANGED <<attempts,versions,retained,overwritten,cancelled,staleDelta>>
PureFallback == /\ phase \in {"sent","running","staged"} /\ phase'="done"
                /\ attempts'=IF cancelled THEN 0 ELSE 1
                /\ UNCHANGED <<versions,verdicts>>
Disconnect == /\ phase="responding" /\ phase'="done"
              /\ attempts'=IF ReplayOnLoss THEN attempts+1 ELSE attempts
              /\ UNCHANGED <<versions,verdicts>>
Reply == /\ phase="responding" /\ phase'="done"
         /\ UNCHANGED <<attempts,versions,verdicts>>
Stay == phase="done" /\ UNCHANGED vars
CommandStep == Fallback \/ Dispatch \/ SaveBeforeBind \/ Begin \/ Invalidate \/ ExternalWrite
        \/ Stage \/ Cancel \/ Commit \/ Remember \/ Reopen
        \/ Borrow \/ Evict \/ Release \/ PureFallback \/ Disconnect
        \/ Reply \/ Stay
Enqueue == /\ phase \in {"sent","running","staged","responding"}
           /\ waiter="absent" /\ waiter'="queued"
           /\ UNCHANGED command
Withdraw == /\ waiter="queued" /\ waiter'="cancelled"
            /\ UNCHANGED command
Admit == /\ waiter="queued" /\ waiter'="active"
         /\ (phase="done" \/ (ReleaseAfterPrepare /\ phase="staged"))
         /\ UNCHANGED command
\* Each reader advances its own cursor. An edit arriving during computation
\* belongs to the next read, even if the earlier result was discarded.
AdvanceCursor == /\ phase="staged" /\ phase' \in {"responding","delta"}
                 /\ ~cancelled /\ pending=0
Step == (CommandStep /\ UNCHANGED waiter) \/ Enqueue \/ Withdraw \/ Admit
Next == \/ /\ Step /\ UNCHANGED <<pending,validation>>
           /\ cursor'=IF AdvanceCursor THEN IF FactFault="clear-new" THEN generation ELSE captured
                       ELSE cursor
        \/ Resolve
        \/ BeginValidation \/ EndValidation
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"connecting","sent","running","staged","delta",
                        "responding","reading","evicted","done"}
          /\ attempts \in 0..2 /\ pendingSave \in BOOLEAN /\ generation \in 1..2 /\ captured \in 0..1
          /\ pending \in 0..Obligations /\ cursor \in 0..2
          /\ validation \in {"reading","validating","consumed","repeated"}
          /\ disk \in 0..1 /\ baseline \in 0..1 /\ retained \in BOOLEAN
          /\ overwritten \in BOOLEAN /\ staleDelta \in BOOLEAN
          /\ cancelled \in BOOLEAN /\ charged \in BOOLEAN
          /\ waiter \in {"absent","queued","cancelled","active"}
FreshAdmission == captured=0 \/ ~pendingSave
ExclusiveCommand == waiter="active" => phase="done"
CompleteFacts == validation \in {"validating","consumed"} => pending=0
SingleCompletion == validation#"repeated"
PreserveLaterEdits == cursor<=captured
NoReplay == attempts<=1
CurrentGeneration == retained => captured=generation
NoStaleReplacement == ~overwritten
DiscardCancelled == cancelled => ~retained
CurrentParent == ~staleDelta
ReaderCharge == charged = (phase \in {"reading","evicted"})
====
