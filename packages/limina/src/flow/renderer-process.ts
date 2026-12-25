import {
  isIntegerNumber,
  parseIntegerPrefix,
} from '../utils/validation/is-integer';
import type {
  FlowRendererParentMessage,
  FlowRendererProcessMessage,
} from './render-model';
import { FlowTerminalRenderer } from './terminal-renderer';

function readReservedTopRows(): number {
  const raw = process.env.LIMINA_FLOW_RESERVED_TOP_ROWS;
  if (raw === undefined) return 0;
  const parsed = parseIntegerPrefix(raw);
  return isIntegerNumber(parsed) && parsed > 0 ? parsed : 0;
}

const renderer = new FlowTerminalRenderer(readReservedTopRows());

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
