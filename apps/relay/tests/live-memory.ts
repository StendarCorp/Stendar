import { Session } from 'node:inspector/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';

const objectGroup = 'live-buffers';

const countHolding = `function (hex) {
  const marker = Buffer.alloc(hex.length / 2);
  marker.write(hex, 'hex');
  return this.filter((memory) => Buffer.from(memory).includes(marker)).length;
}`;

export const liveBuffersHolding = async (marker: string): Promise<number> => {
  await nextTurn();
  const session = new Session();
  session.connect();
  try {
    const prototype = await session.post('Runtime.evaluate', {
      expression: 'ArrayBuffer.prototype',
      objectGroup,
    });
    const { objects } = await session.post('Runtime.queryObjects', {
      prototypeObjectId: String(prototype.result.objectId),
      objectGroup,
    });
    const counted = await session.post('Runtime.callFunctionOn', {
      objectId: String(objects.objectId),
      functionDeclaration: countHolding,
      arguments: [{ value: marker }],
      returnByValue: true,
    });
    if (counted.exceptionDetails !== undefined) throw new Error(counted.exceptionDetails.text);
    return Number(counted.result.value);
  } finally {
    await session.post('Runtime.releaseObjectGroup', { objectGroup });
    session.disconnect();
  }
};
