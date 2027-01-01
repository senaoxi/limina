import type { ResolvedLiminaConfig } from '#config/runner';
import path from 'pathe';
import {
  daemonPolicy,
  type DaemonRoute,
  hasDaemonRuntimeRestrictions,
} from '../cli/daemon-policy';
import type {
  CommandResult,
  GovernanceCommand,
  PreinitializedCliFlow,
} from '../cli/invocation';
import { hasValidDaemonArguments } from '../cli/parse';
import type { DaemonSessionContext } from '../preflight/daemon-bridge';
import { connect, ready } from './connection';
import {
  type Endpoint,
  endpoint,
  EndpointFailure,
  endpointFailure,
  handshakeTimeoutMs,
} from './endpoint';
import { lastExit } from './exit';
import type { BindWorkspaceRequest } from './protocol';
import { StartupFailure } from './startup';

async function restart(
  location: Endpoint,
  request: BindWorkspaceRequest,
): Promise<void> {
  // Only the live owner can issue a handoff. Start through the normal client
  // and endpoint lease, then qualify the transferred data in the new process.
  const [connection, { DaemonComputeClient }] = await Promise.all([
    ready(location),
    import('./compute-client'),
  ]);
  const client = new DaemonComputeClient(
    connection.socket,
    connection.input,
    new AbortController().signal,
  );
  try {
    await client.acquire();
    await client.bindWorkspace(request);
    await client.endCommand(false);
  } finally {
    client.close();
  }
}

export async function manage(
  root: string,
  action: string,
  isJson: boolean,
): Promise<void> {
  const guidance = [
    daemonPolicy().disabledReason,
    'Run an eligible command such as limina check to start the daemon automatically.',
  ]
    .filter(Boolean)
    .join(' ');
  if (action !== 'restart' && action !== 'status' && action !== 'stop')
    throw new Error(`Expected daemon status, stop or restart. ${guidance}`);
  let location: Endpoint;
  let response;
  try {
    location = endpoint(root, false);
    const connection = await connect(location, action);
    connection?.socket.destroy();
    response = connection?.response;
    if (response?.kind === 'restart-binding') {
      await restart(location, response.request);
      const current = await connect(location, 'status');
      current?.socket.destroy();
      response = current?.response;
    }
  } catch (error) {
    const failure = endpointFailure('connect', error);
    if (!isJson) throw failure;
    process.stderr.write(`${JSON.stringify(failure)}\n`);
    process.exitCode = 1;
    return;
  }
  const status =
    response?.kind === 'status'
      ? response.status
      : {
          lastExit: lastExit(location),
          root: location.root,
          running: false,
          ...(response?.kind !== 'stopped' && { guidance }),
        };
  if (isJson) process.stdout.write(`${JSON.stringify(status)}\n`);
  else if (status.running)
    process.stdout.write(
      `Limina daemon running\n${JSON.stringify(status, null, 2)}\n`,
    );
  else {
    process.stdout.write('Limina daemon stopped\n');
    if (action === 'status' && status.lastExit)
      process.stdout.write(`${JSON.stringify(status.lastExit, null, 2)}\n`);
    if (status.guidance) process.stdout.write(`${guidance}\n`);
  }
}

export async function dispatch(options: {
  command: GovernanceCommand;
  config: ResolvedLiminaConfig;
  configUs: number;
  preinitializedFlow?: PreinitializedCliFlow;
  route: DaemonRoute;
  structured: boolean;
  signal: AbortSignal;
}): Promise<CommandResult> {
  const { command, config, preinitializedFlow, route, signal, structured } =
    options;
  signal.throwIfAborted();
  const [
    {
      currentClientGovernanceCollector,
      currentIncrementalTrace,
      currentProfile,
    },
    { ConfigObservation, prepareDaemonConfigTransfer },
  ] = await Promise.all([
    import('../cli/profiling-runtime'),
    import('../preflight/config-observation'),
  ]);
  const profile = currentProfile();
  const governanceCollector = currentClientGovernanceCollector();
  const local = async (failure?: EndpointFailure) => {
    signal.throwIfAborted();
    if (failure) {
      governanceCollector?.recordDaemonFallback(
        failure.stage,
        failure.code,
        failure instanceof StartupFailure ? failure.phase : undefined,
      );
      currentIncrementalTrace()?.emit({
        kind: 'daemon-fallback',
        stage: failure.stage,
        code: failure.code,
      });
      profile?.metric(
        `daemon.fallback.${failure.stage}.${failure.code}`,
        ['invocation'],
        'calls',
        1,
      );
    }
    const { executeGovernance } = await import('../cli/governance');
    signal.throwIfAborted();
    return executeGovernance(
      command,
      config,
      signal,
      structured,
      undefined,
      preinitializedFlow,
    );
  };
  if (!hasValidDaemonArguments(command)) return local();
  const startAt = performance.now();
  const observation = new ConfigObservation(config);
  const transfer = prepareDaemonConfigTransfer(config, observation);
  const data = transfer?.payload;
  // Recheck runtime safety after executable configuration, without reading
  // CI or the user's preference again to select a different route.
  if (
    !transfer ||
    !data ||
    data.length > 32 * 1024 * 1024 ||
    hasDaemonRuntimeRestrictions()
  )
    return local(new EndpointFailure('prepare', 'caller-environment'));
  let connection;
  try {
    // A graph export has no daemon-relative outputs. The caller has already
    // resolved and evaluated the absolute configuration and owns --output.
    const canShareCwd =
      command.name === 'graph' &&
      command.action === 'export' &&
      path.isAbsolute(command.flags.config ?? '') &&
      path.isAbsolute(config.configPath);
    signal.throwIfAborted();
    // Only the additional automatic route charges directory preparation to
    // the budget. Existing routes start their usual clock after endpoint().
    const deadline =
      route.source === 'codex' ? Date.now() + route.timeoutMs : undefined;
    const location = endpoint(config.rootDir);
    connection = await ready(location, {
      canShareCwd,
      deadline: deadline ?? Date.now() + handshakeTimeoutMs,
      enforceDeadline: deadline !== undefined,
      hasGovernanceProfile: governanceCollector !== undefined,
      signal,
    });
  } catch (error) {
    return local(endpointFailure('connect', error));
  }
  const connectUs = Math.max(
    1,
    Math.round((performance.now() - startAt) * 1000),
  );
  profile?.metric('daemon.connect', ['invocation'], 'us', connectUs);
  profile?.metric('daemon.config', ['invocation'], 'us', options.configUs);
  let loaded;
  try {
    loaded = await Promise.all([
      import('./compute-client'),
      import('./compute-snapshot'),
      import('./telemetry'),
      import('../preflight/daemon-bridge'),
    ]);
  } catch (error) {
    connection.socket.destroy();
    throw error;
  }
  const [
    { commandCapabilitiesForPrepare, DaemonComputeClient },
    {
      rehydratePreparedGraph,
      rehydrateValidatedWorkspace,
      replayDaemonProfileTelemetry,
    },
    { DaemonTelemetryCollector },
    {
      DaemonComputeDisconnectedError,
      DaemonGovernanceAbortedError,
      withDaemonSession,
    },
  ] = loaded;
  const telemetryCollector = new DaemonTelemetryCollector({
    connectDurationMs: connection.connectDurationMs,
    spawnDurationMs: connection.spawnDurationMs,
    spawned: connection.spawned,
  });
  const client = new DaemonComputeClient(
    connection.socket,
    connection.input,
    signal,
    telemetryCollector,
  );
  const completion: NonNullable<DaemonSessionContext['completion']> = {
    state: 'pending',
    verdicts: [],
  };
  const session: DaemonSessionContext = {
    completion,
    capabilitiesForPrepare: commandCapabilitiesForPrepare,
    client,
    command,
    config,
    configHash: transfer.configHash,
    configPayload: data,
    connectUs,
    force: command.name === 'check' && command.flags.force === true,
    profile: profile !== undefined,
    rehydratePreparedGraph,
    rehydrateValidatedWorkspace,
    replayProfileTelemetry: replayDaemonProfileTelemetry,
    telemetryCollector,
  };
  let isAdmitted = false;
  try {
    const queuedAt = performance.now();
    try {
      await client.acquire();
      governanceCollector?.expectDaemonProfile();
      const queueDurationMs = Math.max(0, performance.now() - queuedAt);
      telemetryCollector.recordQueue(queueDurationMs);
      profile?.metric(
        'daemon.queue',
        ['invocation'],
        'us',
        Math.round(queueDurationMs * 1000),
      );
      isAdmitted = true;
      try {
        observation.assertStable();
      } catch {
        throw new DaemonGovernanceAbortedError(
          [path.relative(config.rootDir, config.configPath)],
          'configuration-changed',
        );
      }
      const capabilities =
        command.name === 'check'
          ? (await import('../pipeline/steps')).planPipelineSubscriptions(
              config,
              command.pipeline,
            )
          : undefined;
      if (capabilities) session.subscriptionPlan = capabilities;
      if (governanceCollector !== undefined) {
        const effectivePlan =
          capabilities ??
          (
            await import('../core/facts/subscription')
          ).planCapabilitySubscriptions(commandCapabilitiesForPrepare(command));
        governanceCollector.setSubscriptions(
          effectivePlan.capabilities,
          effectivePlan.products,
        );
      }
      const requiresGraph =
        capabilities?.requiresSemanticFacts ??
        // A targeted build prepares only after its entry is known. Binding a
        // full graph here would reject unrelated output declarations.
        (command.name !== 'build' &&
          command.name !== 'proof' &&
          !(command.name === 'graph' && command.action === 'export'));
      const bindStartedAt = performance.now();
      const bound = await client.bindWorkspace({
        deferPreparationFailure:
          command.name === 'check' ||
          command.name === 'source' ||
          (command.name === 'graph' && command.action !== 'export'),
        analysis:
          requiresGraph || session.force
            ? {
                force: session.force,
                profile: session.profile,
                subscriptionCapabilities:
                  capabilities?.capabilities ??
                  commandCapabilitiesForPrepare(command),
              }
            : undefined,
        config: data,
        configHash: transfer.configHash,
        regions: config.regions,
        rootDir: config.rootDir,
      });
      telemetryCollector.recordBind(
        performance.now() - bindStartedAt,
        bound.analysis,
      );
      replayDaemonProfileTelemetry(profile, bound.telemetry);
    } catch (error) {
      client.governanceSignal.throwIfAborted();
      if (isAdmitted && !(error instanceof DaemonComputeDisconnectedError))
        throw error;
      client.close();
      return local(endpointFailure('queue', error));
    }
    const { executeGovernance } = await import('../cli/governance');
    const result = await withDaemonSession(session, () =>
      executeGovernance(
        command,
        config,
        client.governanceSignal,
        structured,
        undefined,
        preinitializedFlow,
      ),
    );
    if (
      completion.state === 'published' &&
      !client.isClosed &&
      completion.verdicts.length > 0
    ) {
      const { publishVerdict } = await import('../governance/verdict-store');
      for (const { namespace, file, baseline, bytes } of completion.verdicts) {
        await publishVerdict({ namespace }, file, baseline, bytes);
      }
    }
    return result;
  } catch (error) {
    const cause = client.governanceSignal.reason ?? error;
    const shouldRecordAttempt =
      isAdmitted && command.name === 'check' && completion.state === 'pending';
    completion.state = 'pending';
    if (!(cause instanceof DaemonGovernanceAbortedError)) throw error;
    if (shouldRecordAttempt) {
      try {
        const { recordEarlyCheckAbort } = await import('../cli/check-run');
        await recordEarlyCheckAbort(config.rootDir, command.pipeline, cause);
      } catch {
        // Preserve the original cancellation if its status cannot be persisted.
      }
    }
    if (!structured) {
      process.stderr.write(`${cause.message} ${cause.files.join(', ')}\n`);
    }
    return {
      passed: false,
      issueCount: 0,
      issues: [],
      aborted: { reason: cause.reason, files: cause.files },
    };
  } finally {
    governanceCollector?.recordRunTelemetry(telemetryCollector);
    try {
      if (isAdmitted && !client.isClosed)
        await client.endCommand(
          completion.state === 'published',
          completion.exportPaths,
        );
    } catch {
      // The server discards unsettled receipts on disconnect. Cleanup cannot
      // replace the foreground result or turn an abort into a local retry.
    } finally {
      client.close();
    }
  }
}
