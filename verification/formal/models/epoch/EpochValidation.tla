---- MODULE EpochValidation ----
EXTENDS Naturals
CONSTANTS ReplacementTiming, RecheckAfterValidation, TrustWatcher
VARIABLES phase,epoch,captured,accepted,replaced,dirty
vars == <<phase,epoch,captured,accepted,replaced,dirty>>
Init == /\ phase="idle" /\ epoch=0 /\ captured=0 /\ accepted=0 /\ replaced=FALSE
        /\ dirty=FALSE
Begin == /\ phase="idle" /\ phase'="analyzing" /\ captured'=epoch
         /\ UNCHANGED <<epoch,accepted,replaced>>
IdentityCheck == /\ phase="analyzing"
                 /\ phase'=IF captured=epoch THEN "validating-inputs" ELSE "rejected"
                 /\ UNCHANGED <<epoch,captured,accepted,replaced>>
ReplaceEpoch == /\ ~replaced
                /\ ((ReplacementTiming="before-identity" /\ phase="analyzing")
                   \/ (ReplacementTiming="during-validation" /\ phase="validating-inputs"))
                /\ epoch'=1 /\ replaced'=TRUE
                /\ UNCHANGED <<phase,captured,accepted>>
FinishValidation == /\ phase="validating-inputs"
                    /\ phase'=IF (RecheckAfterValidation /\ captured#epoch) \/ (dirty /\ ~TrustWatcher)
                               THEN "rejected" ELSE "completed"
                    /\ accepted'=IF phase'="completed" THEN captured ELSE accepted
                    /\ UNCHANGED <<epoch,captured,replaced>>
Stay == phase \in {"completed","rejected"} /\ UNCHANGED vars
\* A reused project may be edited without a watcher notification. The epoch
\* identity stays current, so only input validation can reject this result.
MissedEdit == /\ phase="validating-inputs" /\ ~dirty /\ dirty'=TRUE
              /\ UNCHANGED <<phase,epoch,captured,accepted,replaced>>
Next == ((Begin \/ IdentityCheck \/ ReplaceEpoch \/ FinishValidation \/ Stay) /\ UNCHANGED dirty)
        \/ MissedEdit
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"idle","analyzing","validating-inputs","completed","rejected"}
          /\ epoch \in 0..1 /\ captured \in 0..1 /\ accepted \in 0..1 /\ replaced \in BOOLEAN /\ dirty \in BOOLEAN
AcceptedResultUsesActiveEpoch == phase="completed" => accepted=epoch
ValidatedInputs == phase="completed" => ~dirty
====
