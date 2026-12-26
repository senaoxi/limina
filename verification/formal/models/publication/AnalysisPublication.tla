---- MODULE AnalysisPublication ----
EXTENDS Naturals
CONSTANTS Policy, ConfigKnown, SavedQualified, MaxDrifts, RespectCAS, RespectFinalValidation,
          GuardWriter, RetryEffects, Scoped, IgnoreReadFilter, ReceiptFault
VARIABLES phase, input, observed, epoch, capturedEpoch, retries, provider,
          configStable, externalIndex, baseline, index, restored, commands,
          published, badPublish, rejected, storageFailure, writerCurrent, acknowledgement
publication == <<phase,input,observed,epoch,capturedEpoch,retries,provider,configStable,
          externalIndex,baseline,index,restored,commands,published,badPublish,rejected,storageFailure,writerCurrent>>
vars == <<publication,acknowledgement>>
Enabled == Policy # "disabled"
MayPublish == Policy \in {"write","force"} /\ ConfigKnown
Init == /\ phase="before-command" /\ input=0 /\ observed=0 /\ epoch=0 /\ capturedEpoch=0
        /\ retries=0 /\ provider=0 /\ configStable=TRUE /\ externalIndex=FALSE
        /\ baseline=0 /\ index=0 /\ commands=0 /\ published=FALSE /\ badPublish=FALSE
        /\ rejected=FALSE /\ storageFailure=FALSE /\ writerCurrent=TRUE
        /\ acknowledgement="pending"
        /\ restored=(Enabled /\ Policy # "force" /\ ConfigKnown /\ SavedQualified)
ExecuteCommand == /\ phase="before-command" /\ commands'=1 /\ phase'="ready"
                  /\ UNCHANGED <<input,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,index,restored,published,badPublish,rejected,storageFailure,writerCurrent>>
BeginAnalysis == /\ phase="ready" /\ phase'="analyzing" /\ observed'=input /\ capturedEpoch'=epoch
                 /\ UNCHANGED <<input,epoch,retries,provider,configStable,externalIndex,baseline,index,restored,commands,published,badPublish,rejected,storageFailure,writerCurrent>>
InputDrift == /\ phase \in {"analyzing","checked","lease","blocks"} /\ input < MaxDrifts
              /\ input'=input+1
              /\ UNCHANGED <<phase,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,index,restored,commands,published,badPublish,rejected,storageFailure,writerCurrent>>
ConfigurationDrift == /\ phase \in {"analyzing","checked","lease","blocks"} /\ configStable
                      /\ configStable'=FALSE
                      /\ UNCHANGED <<phase,input,observed,epoch,capturedEpoch,retries,provider,externalIndex,baseline,index,restored,commands,published,badPublish,rejected,storageFailure,writerCurrent>>
OtherIndexWrite == /\ phase \in {"ready","analyzing","checked","lease","blocks","replace-index"}
                         \/ (published /\ acknowledgement="pending")
                   /\ ~externalIndex
                   /\ index'=1 /\ externalIndex'=TRUE
                   /\ UNCHANGED <<phase,input,observed,epoch,capturedEpoch,retries,provider,configStable,baseline,restored,commands,published,badPublish,rejected,storageFailure,writerCurrent>>
RetryAnalysis == /\ phase="analyzing" /\ Enabled /\ configStable /\ observed#input /\ retries=0
                 /\ retries'=1 /\ epoch'=epoch+1 /\ capturedEpoch'=epoch+1 /\ provider'=provider+1 /\ observed'=input
                 /\ commands'=IF RetryEffects THEN commands+1 ELSE commands
                 /\ UNCHANGED <<phase,input,configStable,externalIndex,baseline,index,restored,published,badPublish,rejected,storageFailure,writerCurrent>>
AcceptAnalysis == /\ phase="analyzing" /\ configStable /\ capturedEpoch=epoch
                  /\ (~Enabled \/ observed=input)
                  /\ phase'="checked"
                  /\ UNCHANGED <<input,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,index,restored,commands,published,badPublish,rejected,storageFailure,writerCurrent>>
AbortAnalysis == /\ phase="analyzing"
                 /\ (~configStable \/ (Enabled /\ observed#input /\ retries=1))
                 /\ phase'="aborted" /\ rejected'=TRUE
                 /\ UNCHANGED <<input,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,index,restored,commands,published,badPublish,storageFailure,writerCurrent>>
EnterPublication == /\ phase="checked"
                    /\ IF ~configStable \/ (Enabled /\ observed#input)
                          THEN /\ phase'="aborted" /\ rejected'=TRUE
                          ELSE /\ phase'=IF MayPublish /\ (~Scoped \/ IgnoreReadFilter) THEN "lease" ELSE "closed"
                               /\ UNCHANGED rejected
                    /\ UNCHANGED <<input,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,index,restored,commands,published,badPublish,storageFailure,writerCurrent>>
WriteBlocks == /\ phase="lease"
               /\ IF ~configStable \/ observed#input
                     THEN /\ phase'="aborted" /\ rejected'=TRUE
                     ELSE /\ phase'=IF RespectCAS /\ index#baseline THEN "skipped" ELSE "blocks"
                          /\ UNCHANGED rejected
               /\ UNCHANGED <<input,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,index,restored,commands,published,badPublish,storageFailure,writerCurrent>>
\* The final observation is awaited. Baseline, writer identity and rename
\* are checked synchronously when the replacement callback resumes.
ValidateFinal == /\ phase="blocks"
                 /\ IF RespectFinalValidation /\ (~configStable \/ observed#input)
                       THEN /\ phase'="aborted" /\ rejected'=TRUE
                       ELSE /\ phase'="replace-index" /\ UNCHANGED rejected
                 /\ UNCHANGED <<input,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,index,restored,commands,published,badPublish,storageFailure,writerCurrent>>
RetireWriter == /\ phase="replace-index" /\ writerCurrent /\ writerCurrent'=FALSE
                /\ UNCHANGED <<phase,input,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,index,restored,commands,published,badPublish,rejected,storageFailure>>
CommitIndex == /\ phase="replace-index"
               /\ IF (GuardWriter /\ ~writerCurrent) \/ (RespectCAS /\ index#baseline)
                     THEN /\ phase'="aborted" /\ rejected'=TRUE /\ UNCHANGED <<index,published,badPublish>>
                     ELSE /\ phase'="closed" /\ published'=TRUE /\ index'=2
                          /\ badPublish'=(~MayPublish \/ ~configStable \/ observed#input \/ index#baseline)
                          /\ UNCHANGED rejected
               /\ UNCHANGED <<input,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,restored,commands,storageFailure,writerCurrent>>
StorageFailure == /\ phase="blocks" /\ phase'="skipped" /\ storageFailure'=TRUE
                  /\ UNCHANGED <<input,observed,epoch,capturedEpoch,retries,provider,configStable,externalIndex,baseline,index,restored,commands,published,badPublish,rejected,writerCurrent>>
Stay == phase \in {"closed","aborted","skipped"} /\ UNCHANGED vars
\* A successful rename authorizes the disk result. A later optional cache
\* acknowledgement cannot authorize a different revision or rerun effects.
ConfirmRevision == /\ published /\ acknowledgement="pending"
                   /\ acknowledgement'=IF index=2 \/ ReceiptFault="stale" THEN "retained" ELSE "discarded"
                   /\ UNCHANGED publication
LoseAcknowledgement == /\ published /\ acknowledgement="pending" /\ acknowledgement'="lost"
                       /\ commands'=IF ReceiptFault="retry" THEN commands+1 ELSE commands
                       /\ UNCHANGED <<phase,input,observed,epoch,capturedEpoch,retries,provider,configStable,
                                      externalIndex,baseline,index,restored,published,badPublish,rejected,storageFailure,writerCurrent>>
WriteStep == ExecuteCommand \/ BeginAnalysis \/ InputDrift \/ ConfigurationDrift \/ OtherIndexWrite
        \/ RetryAnalysis \/ AcceptAnalysis \/ AbortAnalysis \/ EnterPublication
        \/ WriteBlocks \/ ValidateFinal \/ RetireWriter \/ CommitIndex \/ StorageFailure \/ Stay
Next == (WriteStep /\ UNCHANGED acknowledgement) \/ ConfirmRevision \/ LoseAcknowledgement
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"before-command","ready","analyzing","checked","lease","blocks","replace-index","closed","aborted","skipped"}
          /\ input \in 0..MaxDrifts /\ observed \in 0..MaxDrifts /\ retries \in 0..1 /\ epoch=retries /\ provider=retries
          /\ index \in 0..2 /\ commands \in 0..2 /\ writerCurrent \in BOOLEAN
          /\ acknowledgement \in {"pending","retained","discarded","lost"}
NoEffectReplay == commands<=1
RestorePolicy == restored => (Enabled /\ Policy#"force" /\ ConfigKnown /\ SavedQualified)
PublishPolicy == published => (MayPublish /\ ~Scoped)
NoStalePublication == ~badPublish
CurrentWriterPublication == published => writerCurrent
CurrentAcknowledgement == acknowledgement="retained" => published /\ index=2
====
