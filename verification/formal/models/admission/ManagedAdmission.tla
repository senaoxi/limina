---- MODULE ManagedAdmission ----
EXTENDS Naturals
CONSTANTS Fault, InitialLabel, MaxView, Change
VARIABLES view, pc, held, effect, membership, observed, graphInputs, evidenceReady, validation
vars == <<view, pc, held, effect, membership, observed, graphInputs, evidenceReady, validation>>
Targets == {"root", "independent"}
Nodes == Targets \cup {"middle", "provider"}
Stages == {"mutation", "launch", "output-copy"}
NextStage(s) == CASE s = "mutation" -> "launch" [] s = "launch" -> "output-copy" [] OTHER -> "done"
NoPermit == [target |-> "none", stage |-> "none", view |-> 0]
Init == /\ view = 0 /\ pc = [t \in Targets |-> "mutation"] /\ held = NoPermit
        /\ membership="original" /\ observed="unread" /\ graphInputs="pending"
        /\ evidenceReady=TRUE
        /\ validation = [state |-> "idle", revision |-> 0, started |-> 0,
                         live |-> "original", promoted |-> FALSE]
        /\ effect = [discovery |-> "original", membershipAtLaunch |-> "original", target |-> "none",
                     stage |-> "none", issued |-> NoPermit, at |-> 0, qualified |-> TRUE, freshInputs |-> TRUE]
\* An implicit edge belongs to a selected generated config, even without a scheduler edge.
References(v) == {<<"root","middle">>} \cup
  (IF InitialLabel \/ Change = "label" \/ v > 0 THEN {<<"middle","provider">>} ELSE {})
Schedule == {}
Follow(r, ns) == ns \cup {n \in Nodes : \E m \in ns : <<m,n>> \in r}
Traversed(t,v) == LET rel == IF Fault = "schedule" THEN Schedule ELSE References(v)
                    one == Follow(rel, {t})
                IN IF Fault = "one-hop" THEN {t} ELSE one
Label(v) == InitialLabel \/ Change = "graph" \/ v > 0
Decide(t,v) == LET graph == IF Fault = "old-graph" THEN 0 ELSE v
               IN ~(Label(v) /\ "middle" \in Traversed(t,graph) /\ <<"middle","provider">> \in References(graph))
\* The oracle comes from the fixture's source labels and target membership, not Traversed.
Forbidden(t,v) == t = "root" /\ (InitialLabel \/ v # 0)
\* Standalone B1 completion precedes the B2 graph input collection.
ObserveOwnership == /\ observed="unread" /\ observed'=membership
                    /\ UNCHANGED <<view,pc,held,effect,membership,graphInputs,evidenceReady,validation>>
PrepareGraph == /\ observed#"unread" /\ graphInputs="pending"
                /\ graphInputs'=IF Fault="drop-discovery-input" THEN "omitted" ELSE observed
                /\ UNCHANGED <<view,pc,held,effect,membership,observed,evidenceReady,validation>>
\* One external include-set change between admissions, without a view change.
ChangeMembership == /\ Change="membership" /\ membership="original" /\ held=NoPermit
                    /\ membership'="edited" /\ UNCHANGED <<view,pc,held,effect,observed,graphInputs,evidenceReady,validation>>
\* Scoped compilation receipts can become unavailable while the launch
\* callback holds a permit. The independent target has its own evidence.
LoseEvidence == /\ Change="compilation" /\ pc["root"]="launch" /\ evidenceReady
                /\ evidenceReady'=FALSE
                /\ UNCHANGED <<view,pc,held,effect,membership,observed,graphInputs,validation>>
TracksValidation(t,s) == Change="validation" /\ t="root" /\ s="launch"
ValidatingLaunch == TracksValidation(held.target,held.stage)
\* The protected input changes after issue and before the fresh observation.
ChangeValidationInput == /\ ValidatingLaunch /\ validation.state \in {"idle","pending"}
                         /\ validation.live="original"
                         /\ validation'=[validation EXCEPT !.live="edited"]
                         /\ UNCHANGED <<view,pc,held,effect,membership,observed,graphInputs,evidenceReady>>
BeginValidation == /\ ValidatingLaunch /\ validation.state="idle"
                   /\ validation'=[validation EXCEPT !.state="pending",
                                                       !.started=validation.revision]
                   /\ UNCHANGED <<view,pc,held,effect,membership,observed,graphInputs,evidenceReady>>
\* An independent managed write invalidates shared read-only observations
\* without changing this target's reserved inputs.
InvalidateValidation == /\ validation.state="pending" /\ validation.revision=validation.started
                        /\ validation'=[validation EXCEPT !.revision=@+1]
                        /\ UNCHANGED <<view,pc,held,effect,membership,observed,graphInputs,evidenceReady>>
FinishValidation == /\ validation.state="pending"
                    /\ LET observedInput == IF Fault="reuse-validation-replay" THEN "original" ELSE validation.live
                           ok == observedInput="original"
                           canPromote == (ok \/ Fault="promote-failed-validation") /\
                                         (validation.revision=validation.started \/ Fault="ignore-validation-revision")
                       IN validation'=[validation EXCEPT !.state=IF ok THEN "passed" ELSE "failed",
                                                          !.revision=IF ok THEN @ ELSE @+1,
                                                          !.promoted=canPromote]
                    /\ UNCHANGED <<view,pc,held,effect,membership,observed,graphInputs,evidenceReady>>
Qualified(t) == t#"root" \/ evidenceReady
DiscoveryAllows(t) == t#"root" \/ pc[t]#"launch" \/ graphInputs="omitted" \/ graphInputs=membership
Issue(t) == /\ graphInputs#"pending" /\ held = NoPermit /\ pc[t] \in Stages
            /\ IF Decide(t,view) /\ DiscoveryAllows(t) /\ Qualified(t)
                 THEN /\ held' = [target |-> t, stage |-> pc[t], view |-> view] /\ UNCHANGED pc
                 ELSE /\ pc' = [pc EXCEPT ![t] = "refused"] /\ UNCHANGED held
            /\ UNCHANGED <<view,effect,membership,observed,graphInputs,evidenceReady,validation>>
Consume(t,s) == /\ held # NoPermit /\ pc[t] \in Stages
                /\ (Fault = "wrong-target" \/ held.target = t)
                /\ (Fault = "wrong-stage" \/ (held.stage = s /\ pc[t] = s))
                /\ (Fault = "old-permit" \/ held.view = view)
                /\ (Fault = "skip-compilation-recheck" \/ Qualified(t))
                /\ (~TracksValidation(t,s) \/ validation.state="passed")
                /\ effect' = [discovery |-> observed, membershipAtLaunch |-> membership, target |-> t,
                              stage |-> s, issued |-> held, at |-> view, qualified |-> Qualified(t),
                              freshInputs |-> (~TracksValidation(t,s) \/ validation.live="original")]
                /\ pc' = [pc EXCEPT ![t] = NextStage(s)]
                /\ held' = NoPermit /\ UNCHANGED <<view,membership,observed,graphInputs,evidenceReady,validation>>
\* Callback unwinds without performing a protected effect.
Release == /\ held # NoPermit /\ held' = NoPermit
           /\ (~ValidatingLaunch \/ validation.state#"pending")
           /\ pc'=IF ValidatingLaunch /\ validation.state#"idle" THEN [pc EXCEPT !["root"]="refused"] ELSE pc
           /\ UNCHANGED <<view,effect,membership,observed,graphInputs,evidenceReady,validation>>
Refresh == /\ view < MaxView /\ view' = view+1 /\ UNCHANGED <<held,pc,effect,membership,observed,graphInputs,evidenceReady,validation>>
Finish == /\ \A t \in Targets : pc[t] \in {"done","refused"}
          /\ UNCHANGED vars
Next == ObserveOwnership \/ PrepareGraph \/ ChangeMembership \/ LoseEvidence
        \/ BeginValidation \/ ChangeValidationInput \/ InvalidateValidation \/ FinishValidation
        \/ (\E t \in Targets : Issue(t) \/ (\E s \in Stages : Consume(t,s))) \/ Release \/ Refresh \/ Finish
Spec == Init /\ [][Next]_vars
DeniedHasNoEffect == effect.target = "none" \/ ~Forbidden(effect.target,effect.at)
CurrentDiscoveryAtLaunch == effect.target#"root" \/ effect.stage#"launch" \/ effect.discovery=effect.membershipAtLaunch
CurrentCompilationEvidence == effect.qualified
FreshValidationInputs == effect.freshInputs
CurrentValidationPromotion == ~validation.promoted \/
                              (validation.state="passed" /\ validation.revision=validation.started)
NoSameViewRefusal == ~(pc["root"]="refused" /\ view=0 /\ graphInputs=observed /\ observed#membership)
ScopedEffect == effect.target = "none" \/ (effect.target = effect.issued.target /\ effect.stage = effect.issued.stage /\ effect.at = effect.issued.view)
\* Existential controls: expect a counterexample, never assert eventual progress.
NoIndependentCompletion == ~(pc["independent"] = "done" /\ pc["root"] = "refused")
NoLateCopyRefusal == ~(effect.target = "root" /\ effect.stage = "launch" /\ pc["root"] = "refused")
====
