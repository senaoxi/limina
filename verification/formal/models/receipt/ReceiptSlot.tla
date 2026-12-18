---- MODULE ReceiptSlot ----
EXTENDS Naturals, FiniteSets
CONSTANTS MaxAttempts, GuardSlot, GuardPromise, GuardGeneration, GuardFailedClear, WrongGeneration, HandoffFault
VARIABLES g, slot, provider, refreshes, flight, receipt, receiptG,
          state, originSlot, originG, starts, staleAdopted, cancelledNew, handoff
Tokens == 1..MaxAttempts
manager == <<g,slot,provider,refreshes,flight,receipt,receiptG,state,originSlot,originG,starts,staleAdopted,cancelledNew>>
vars == <<manager,handoff>>
Init == /\ g=0 /\ slot=0 /\ provider=0 /\ refreshes=0 /\ flight=0 /\ receipt=0 /\ receiptG=0
        /\ state=[t \in Tokens |-> "unused"] /\ originSlot=[t \in Tokens |-> 0]
        /\ originG=[t \in Tokens |-> 0] /\ starts=0 /\ staleAdopted=FALSE /\ cancelledNew=FALSE
        /\ handoff=[phase |-> "producer", proof |-> "none", mirrors |-> FALSE, current |-> TRUE]
Begin == /\ receipt=0 /\ flight=0 /\ starts < MaxAttempts
         /\ LET t == starts+1 IN
              /\ state'=[state EXCEPT ![t]="pending"]
              /\ originSlot'=[originSlot EXCEPT ![t]=slot]
              /\ originG'=[originG EXCEPT ![t]=g]
              /\ flight'=t
         /\ starts'=starts+1
         /\ UNCHANGED <<g,slot,provider,refreshes,receipt,receiptG,staleAdopted,cancelledNew>>
Replan == /\ refreshes=0 /\ provider'=provider+1 /\ refreshes'=1
          /\ UNCHANGED <<g,slot,flight,receipt,receiptG,state,originSlot,originG,starts,staleAdopted,cancelledNew>>
Advance == /\ g=0 /\ g'=1 /\ slot'=slot+1 /\ provider'=provider+1 /\ flight'=0 /\ receipt'=0 /\ receiptG'=1
           /\ UNCHANGED <<refreshes,state,originSlot,originG,starts,staleAdopted,cancelledNew>>
\* A producer handoff replaces the complete slot without advancing the command.
ReplaceSlot == /\ slot=g /\ slot'=slot+1 /\ provider'=provider+1
               /\ flight'=0 /\ receipt'=0 /\ receiptG'=g
               /\ UNCHANGED <<g,refreshes,state,originSlot,originG,starts,staleAdopted,cancelledNew>>
Success(t) == /\ state[t]="pending"
              /\ LET rg == IF WrongGeneration THEN 1-originG[t] ELSE originG[t]
                     current == ((GuardSlot => slot=originSlot[t])
                                /\ (GuardPromise => flight=t)
                                /\ (GuardGeneration => g=rg))
                 IN /\ receipt'=IF current THEN t ELSE receipt
                    /\ receiptG'=IF current THEN rg ELSE receiptG
                    /\ flight'=IF current THEN 0 ELSE flight
                    /\ staleAdopted'=(staleAdopted \/ (current /\ (slot#originSlot[t] \/ flight#t \/ g#rg)))
              /\ state'=[state EXCEPT ![t]="resolved"]
              /\ UNCHANGED <<g,slot,provider,refreshes,originSlot,originG,starts,cancelledNew>>
Failure(t) == /\ state[t]="pending"
              /\ LET clear == ~GuardFailedClear \/ (slot=originSlot[t] /\ flight=t)
                 IN /\ cancelledNew'=(cancelledNew \/ (clear /\ flight#0 /\ flight#t))
                    /\ flight'=IF clear THEN 0 ELSE flight
              /\ state'=[state EXCEPT ![t]="failed"]
              /\ UNCHANGED <<g,slot,provider,refreshes,receipt,receiptG,originSlot,originG,starts,staleAdopted>>
Stay == /\ \A t \in Tokens : state[t] # "pending"
        /\ receipt#0 \/ flight#0 \/ starts=MaxAttempts
        /\ UNCHANGED vars
\* The producer graph exists before a successful build can issue a receipt.
\* A remote consumer or a local continuation must check the same evidence.
FinishProducer(proof) == /\ handoff.phase="producer"
                         /\ handoff'=[handoff EXCEPT !.proof=proof, !.phase="materialize"]
                         /\ UNCHANGED manager
MaterializeMirrors == /\ handoff.phase="materialize" /\ handoff.proof="issued"
                      /\ handoff'=[handoff EXCEPT !.mirrors=TRUE, !.phase="request"]
                      /\ UNCHANGED manager
ChangeDeclaration == /\ handoff.phase \in {"request","remote","local"} /\ handoff.current
                     /\ handoff'=[handoff EXCEPT !.current=FALSE]
                     /\ UNCHANGED manager
RequestConsumer == /\ handoff.phase="request"
                   /\ handoff'=[handoff EXCEPT !.phase="remote"]
                   /\ UNCHANGED manager
Disconnect == /\ handoff.phase="remote"
              /\ handoff'=[handoff EXCEPT !.phase="local"]
              /\ UNCHANGED manager
AdoptConsumer == /\ (handoff.phase \in {"remote","local"} /\ (handoff.current \/ HandoffFault="skip-output"))
                     \/ (handoff.phase="materialize" /\
                           ((HandoffFault="producer-only" /\ handoff.proof#"issued")
                            \/ (HandoffFault="skip-mirrors" /\ handoff.proof="issued")))
                 /\ ReplaceSlot
                 /\ handoff'=[handoff EXCEPT !.phase="consumer"]
Reject == /\ (handoff.phase="materialize" /\ handoff.proof#"issued")
             \/ (handoff.phase \in {"remote","local"} /\ ~handoff.current)
          /\ handoff'=[handoff EXCEPT !.phase="rejected"]
          /\ UNCHANGED manager
HandoffStep == (\E proof \in {"issued","failed","copied"} : FinishProducer(proof))
               \/ MaterializeMirrors \/ ChangeDeclaration \/ RequestConsumer \/ Disconnect
               \/ AdoptConsumer \/ Reject \/ (handoff.phase \in {"consumer","rejected"} /\ UNCHANGED vars)
SlotStep == Begin \/ Replan \/ ReplaceSlot \/ Advance \/ (\E t \in Tokens : Success(t) \/ Failure(t)) \/ Stay
Next == IF HandoffFault="off" THEN SlotStep /\ UNCHANGED handoff ELSE HandoffStep
Spec == Init /\ [][Next]_vars
TypeOK == /\ g \in 0..1 /\ slot \in g..(g+1) /\ provider=slot+refreshes /\ refreshes \in 0..1
          /\ flight \in 0..MaxAttempts /\ receipt \in 0..MaxAttempts /\ starts \in 0..MaxAttempts
          /\ state \in [Tokens -> {"unused","pending","resolved","failed"}]
ReceiptCurrentGeneration == receipt=0 \/ receiptG=g
NoStaleAdoption == ~staleAdopted
OldFailureCannotClearNew == ~cancelledNew
IssuedProducer == handoff.phase="consumer" => handoff.proof="issued"
CurrentMirrors == handoff.phase="consumer" /\ handoff.proof="issued" => handoff.mirrors /\ handoff.current
NoConsumer == handoff.phase#"consumer"
====
