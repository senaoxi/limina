# Epoch replacement during validation

The [implementation replay](../../../../packages/limina/integration/formal/epoch.mjs) runs three schedules with publication disabled. Serialized completion returns the active epoch. Replacement before the first identity check or while an asynchronous input read is blocked rejects. Commit `4791e9a1` added the final identity check inside the controller attempt.

```sh
RUN=$(mktemp -d)
node verification/formal/run.mjs --suite pilot --profile epoch/epoch-validation-boundary.cfg --out "$RUN/model"
node verification/formal/run.mjs --suite pilot --profile epoch/mutation-skip-final-identity.cfg --out "$RUN/mutation"
node --import tsx verification/formal/evidence/epoch/replay.mjs "$RUN/implementation"
```

The [historical trace excerpt](validation.trace.txt) and [state diagram](boundary.mmd) show the old controller without the final identity check. The mutation reproduces that path in the model. The replay observes the internal attempt boundary. CLI publication and later use of the returned value have separate lifetime checks.
