/** A violation of the RTMP protocol by the peer. The connection closes with reason `protocol_error`. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}
