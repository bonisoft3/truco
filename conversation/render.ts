import { targetAllowed, type Target, type View } from "./game.ts";

export type Frame = {
  id: string; revision: number; hand: number; image: string; description: string;
  targets: Target[]; primary: string[];
};
export type Capture = { png: Uint8Array<ArrayBuffer>; description: string; targets: Target[]; primary: string[] };
export type RasterFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type Control = Target & { primary: boolean };

/** Truco's frame over raster's: the drawn controls a seat's projection
 * permits are its targets, and up to three of them its primary actions. */
export class Renderer {
  #url: string;
  #fetch: RasterFetch;

  constructor(url: string, fetchImpl: RasterFetch = (input, init) => globalThis.fetch(input, init)) {
    if (!URL.canParse(url)) throw new Error(`Raster URL ${url} is not a URL`);
    this.#url = url;
    this.#fetch = fetchImpl;
  }

  async capture(html: string, view: View): Promise<Capture> {
    const res = await this.#fetch(new URL("raster", this.#url.endsWith("/") ? this.#url : `${this.#url}/`), {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({html, viewport: {width: 390, height: 330, scale: 2}, selector: "#screen"}),
    });
    if (!res.ok) throw new Error(`raster answered ${res.status}: ${(await res.text()).trim()}`);
    const frame: {png: string; description: string; controls: Control[]} = await res.json();
    const eligible = frame.controls.filter(target => targetAllowed(target, view));
    const targets = eligible.map(({primary: _, ...target}) => target);
    const primary = eligible.filter(target => target.primary).slice(0, 3).map(target => target.id);
    return {png: Uint8Array.from(atob(frame.png), c => c.charCodeAt(0)), description: frame.description, targets, primary};
  }
}
