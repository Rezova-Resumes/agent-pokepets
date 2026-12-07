// In-memory GitHub for release tests. Behaves like the real API where it matters: drafts are
// found by listing, an asset name can't be uploaded twice, failed uploads can leave a
// half-uploaded asset, and any call can be made to fail once.

import fs from "node:fs";
import path from "node:path";
import { ReleaseError } from "../../scripts/lib/release-core.mjs";

export class FakeGitHub {
  name = "fake/repo (private)";
  visibility = "PRIVATE";
  releases = [];
  calls = [];
  /** op → "before" (fail, nothing happens) or "after" (happens, then the response is lost). */
  faults = {};
  /** Asset name whose upload fails half-way, leaving a "starter" asset. */
  partialUpload = null;
  /** Asset names whose downloads come back corrupted. */
  corrupt = new Set();
  #id = 1;

  #fault(op, when) {
    if (this.faults[op] !== when) return;
    delete this.faults[op];
    throw new Error(`network error during ${op}`);
  }
  #call(op) {
    this.calls.push(op);
    this.#fault(op, "before");
  }
  #copy(r) {
    return r && { id: r.id, tag: r.tag, draft: r.draft, url: r.url, assets: r.assets.map(({ id, name, size, state }) => ({ id, name, size, state })) };
  }
  #byTag(tag) {
    return this.releases.find((r) => r.tag === tag);
  }

  async requireAccess() {
    this.#call("requireAccess");
    if (this.visibility !== "PRIVATE") throw new ReleaseError(`fake/repo is ${this.visibility}, not private.`);
  }
  async findRelease(tag) {
    this.#call("findRelease");
    const found = this.releases.filter((r) => r.tag === tag);
    if (found.length > 1) throw new ReleaseError("duplicate releases");
    return this.#copy(found[0]);
  }
  async createDraft({ tag, title, notesFile, prerelease }) {
    this.#call("createDraft");
    const id = this.#id++;
    const r = { id, tag, title, body: fs.readFileSync(notesFile, "utf8"), prerelease, draft: true, url: `https://example.test/releases/${id}`, assets: [] };
    this.releases.push(r);
    this.#fault("createDraft", "after");
    return this.#copy(r);
  }
  async deleteAsset(release, asset) {
    this.#call("deleteAsset");
    const r = this.releases.find((x) => x.id === release.id);
    r.assets = r.assets.filter((a) => a.id !== asset.id);
  }
  async upload(release, file) {
    this.#call("upload");
    const r = this.#byTag(release.tag);
    const name = path.basename(file);
    if (r.assets.some((a) => a.name === name)) throw new Error(`422 already_exists: ${name}`);
    const data = fs.readFileSync(file);
    if (this.partialUpload === name) {
      this.partialUpload = null;
      r.assets.push({ id: this.#id++, name, size: Math.floor(data.length / 2), state: "starter", data: data.subarray(0, data.length / 2) });
      throw new Error(`connection reset uploading ${name}`);
    }
    r.assets.push({ id: this.#id++, name, size: data.length, state: "uploaded", data });
    this.#fault("upload", "after");
  }
  async download(release, asset, dest) {
    this.#call("download");
    const a = this.releases.find((x) => x.id === release.id).assets.find((x) => x.id === asset.id);
    fs.writeFileSync(dest, this.corrupt.has(a.name) ? Buffer.concat([a.data, Buffer.from("!")]) : a.data);
  }
  async publishDraft(release, { prerelease }) {
    this.#call("publishDraft");
    const r = this.releases.find((x) => x.id === release.id);
    r.draft = false;
    r.prerelease = prerelease;
    this.#fault("publishDraft", "after");
  }
}
