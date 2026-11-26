// mysql2 runs its parser at runtime without a public TypeScript declaration.
type PacketParser = { execute(chunk: Buffer): void; hasPendingData(): boolean };
type WireConnection = {
  config: { compress?: unknown };
  packetParser: PacketParser;
  stream: { destroyed: boolean; destroy(error: Error): void };
};

// Match the PostgreSQL message cap, leaving room above the retained-result budget for rows the grid discards.
const maxMySqlPacketBytes = 16 * 1024 * 1024;
const maxPhysicalPayload = 0xffffff;

/** Close the session before mysql2 buffers a logical packet, including its continuations, over 16 MiB. */
export function limitMySqlPackets(connection: object) {
  const wire = connection as WireConnection;
  // Compression swaps in a parser with 7-byte frames that this check would not see.
  if (wire.config.compress) throw new Error('Compressed MySQL connections are not supported.');
  const parser = wire.packetParser;
  const header = Buffer.alloc(4);
  let headerBytes = 0;
  let bodyBytes = 0;
  let logicalBytes = 0;
  // Both the plaintext socket and the socket startTLS swaps in feed bytes through connection.packetParser.execute.
  wire.packetParser = {
    hasPendingData: () => parser.hasPendingData(),
    execute(chunk) {
      if (wire.stream.destroyed) return;
      for (let offset = 0; offset < chunk.length;) {
        if (bodyBytes > 0) {
          const size = Math.min(bodyBytes, chunk.length - offset);
          bodyBytes -= size;
          offset += size;
          continue;
        }
        const start = offset;
        const size = Math.min(header.length - headerBytes, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + size);
        headerBytes += size;
        offset += size;
        if (headerBytes < header.length) break;

        headerBytes = 0;
        bodyBytes = header.readUIntLE(0, 3);
        logicalBytes += bodyBytes;
        if (logicalBytes > maxMySqlPacketBytes) {
          if (start > 0) parser.execute(chunk.subarray(0, start));
          wire.stream.destroy(new Error('A MySQL packet exceeds the 16 MiB wire limit. The SQL session was closed.'));
          return;
        }
        // A full-size payload continues in the next physical packet.
        if (bodyBytes < maxPhysicalPayload) logicalBytes = 0;
      }
      parser.execute(chunk);
    },
  };
}
