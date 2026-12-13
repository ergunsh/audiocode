import {randomUUID} from "node:crypto";
import {historyLimit, presetName, soundLabel, type CanvasHistoryItem, type CanvasSnapshot} from "../canvas.js";
import type {EvaluatedProject} from "./evaluate.js";

interface Entry {
  item: CanvasHistoryItem;
  project: EvaluatedProject;
}

// One listener, one project. Keep references to prepared scores, never user
// functions, decoded buffers or instructions to re-run an obsolete program.
export class CanvasHistory {
  #entries: Entry[] = [];
  #saved: Entry[] = [];
  #heard: Entry[] = [];
  #round = 1;

  get items() { return this.#entries.map(entry => entry.item); }
  find(id: unknown) { return this.#entries.find(entry => entry.item.id === id); }

  #entry(project: EvaluatedProject, take: number, label: string, variation?: number): Entry {
    return {project, item: {id: randomUUID(), take, round: this.#round, label,
      ...(variation !== undefined && {variation}), ...(project.takeNote && {note:project.takeNote})}};
  }

  preview(project: EvaluatedProject, take: number, canvas: CanvasSnapshot) {
    // Slider positions are disposable. Remember distinct named alternatives
    // tried by the listener, even if they later switched back to Original.
    if (project.prepared.projectHash === canvas.sourceHash) return;
    const name = presetName(canvas, canvas.values);
    if (!name) return;
    this.#heard = [this.#entry(project, take, name),
      ...this.#heard.filter(e => e.project.prepared.projectHash !== project.prepared.projectHash)].slice(0, 3);
  }

  capture(project: EvaluatedProject, take: number, canvas: CanvasSnapshot) {
    const saved = canvas.variations?.at(-1);
    if (saved) {
      this.#saved.unshift(this.#entry(project, take, soundLabel(canvas, saved.values), saved.number));
      this.#saved.length = Math.min(historyLimit, this.#saved.length);
    }
  }

  replace(authored: EvaluatedProject, audition: EvaluatedProject, take: number,
          canvas: CanvasSnapshot | undefined, audioChanged: boolean) {
    const scores = new Set(this.#saved.map(entry => entry.project.prepared.projectHash));
    const prior = [...this.#saved];
    const add = (entry: Entry) => {
      const hash = entry.project.prepared.projectHash;
      if (scores.has(hash)) return;
      scores.add(hash);
      prior.push(entry);
    };
    if (canvas && audition.prepared.projectHash !== authored.prepared.projectHash)
      add(this.#entry(audition, take, soundLabel(canvas, canvas.values)));
    for (const entry of this.#heard) add(entry);
    if (audioChanged) add(this.#entry(authored, take, "Original"));
    if (prior.length) {
      this.#entries = [...prior, ...this.#entries].slice(0, historyLimit);
      this.#round++;
    }
    this.#saved = [];
    this.#heard = [];
  }
}
