import type {
  FlowRendererParentMessage,
  FlowRendererProcessMessage,
} from './render-model';
import { FlowTerminalRenderer } from './terminal-renderer';

const renderer = new FlowTerminalRenderer();

function send(message: FlowRendererParentMessage): void {
  if (typeof process.send === 'function') process.send(message);
}

function disconnectRenderer(exitCode: number): void {
  process.exitCode = exitCode;
  if (process.connected) process.disconnect();
}

function handleProcessMessage(message: FlowRendererProcessMessage): void {
  try {
    if (
      process.env.LIMINA_FLOW_RENDERER_TEST_CRASH === '1' &&
      message.type === 'snapshot'
    ) {
      disconnectRenderer(1);
      return;
    }
    renderer.update(message);
    if (message.type === 'suspend') send({ type: 'suspended' });
    else if (message.type === 'close') {
      send({ type: 'closed' });
      setImmediate(disconnectRenderer, 0);
    }
  } catch (error) {
    send({
      message: error instanceof Error ? error.message : String(error),
      type: 'failed',
    });
  }
}

process.on('message', handleProcessMessage);
send({ type: 'ready' });
