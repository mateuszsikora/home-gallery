import type { ServerResponse } from 'node:http';

/**
 * The media responses still being sent. A paused video player leaves one open
 * for as long as it likes, and closing the server waits for every response, so
 * shutdown has to cut them off. It is the response that is tracked rather than
 * the file: the file is closed once its last bytes are read, which can be long
 * before the client takes them.
 */
export class OpenMediaResponses {
  readonly #open = new Set<ServerResponse>();
  #closing = false;

  track(response: ServerResponse): void {
    // The client left while the file was being opened. Its `close` event has
    // passed, so nothing would ever take the response out of the set again.
    if (response.destroyed) return;

    // A request accepted just before shutdown may only get here after it.
    if (this.#closing) {
      response.destroy();
      return;
    }

    this.#open.add(response);
    response.once('close', () => {
      this.#open.delete(response);
    });
  }

  /** Cuts off every response, and any that a pending request still starts. */
  destroyAll(): void {
    this.#closing = true;

    for (const response of this.#open) {
      response.destroy();
    }
  }
}
