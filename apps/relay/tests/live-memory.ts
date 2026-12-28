import { Session } from 'node:inspector/promises';

const countHolding = `function (hex) {
  const marker = Buffer.alloc(hex.length / 2);
  marker.write(hex, 'hex');
  return this.filter((memory) => Buffer.from(memory).includes(marker)).length;
}`;

export const liveBuffersHolding = async (marker: string): Promise<number> => {
  const session = new Session();
  session.connect();
  try {
    const prototype = await session.post('Runtime.evaluate', {
      expression: 'ArrayBuffer.prototype',
    });
    const { objects } = await session.post('Runtime.queryObjects', {
      prototypeObjectId: String(prototype.result.objectId),
    });
    const objectId = String(objects.objectId);
    const counted = await session.post('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: countHolding,
      arguments: [{ value: marker }],
      returnByValue: true,
    });
    await session.post('Runtime.releaseObject', { objectId });
    if (counted.exceptionDetails !== undefined) throw new Error(counted.exceptionDetails.text);
    return Number(counted.result.value);
  } finally {
    session.disconnect();
  }
};
