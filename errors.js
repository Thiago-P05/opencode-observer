// Every failure the HTTP layer is allowed to describe. The code is a fixed
// identifier; a message from a dependency never reaches the client.
export class HttpError extends Error {
  constructor(status, code) {
    super(code)
    this.name = "HttpError"
    this.status = status
    this.code = code
  }
}

export function fail(status, code) {
  throw new HttpError(status, code)
}
