// Settings view of the Intercom panel: the team-wide start prompts and the Maestro prompt, kept on the server.
// Read with `intercom config get --json`; saved with `intercom config set <key> --file <path>` (Herdr's exec cannot
// feed stdin, so the text goes through a private temporary file) and reset with `intercom config reset <key>`.
// The text boxes are made once, from the panel's init; nothing here runs a command while rendering.
import { div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { oneLine } from "./seen.js";
import { SETTINGS, settingStatus, settingToLoad } from "./board.js";
import { theme, exec, writeTextFile } from "herdr";

const ROW_PX = 17; // one text row in the boxes, for their height

export class SettingsView {
  constructor(panel) {
    this.panel = panel;
    this.data = null;      // the server's settings ({ key: { value, default, isDefault, updatedBy, updatedAt } })
    this.boxes = {};       // key -> TextareaState, made by makeInputs()
    this.loaded = {};      // key -> the text last put in the box from the server (to tell an unsaved edit)
    this.busy = new Set(); // keys with a save or reset running
    this.loading = false;
    this.again = false;    // a load was asked for while one ran
    this.error = null;
    this.note = {};        // key -> "saved" / "reset", until the next change
  }

  // called from the panel's init (TextareaState.new is refused during render)
  makeInputs() {
    for (const s of SETTINGS) {
      if (this.boxes[s.key]) continue;
      const box = TextareaState.new({ value: "", rows: s.rows });
      box.on("change", (_e, cx) => { if (this.note[s.key]) { delete this.note[s.key]; cx.notify(); } });
      this.boxes[s.key] = box;
    }
  }

  // a load asked for while one runs (after a save, say) is run once more when that one ends: it may predate the save
  load(cx) {
    if (this.loading) { this.again = true; return; }
    this.loading = true;
    this.again = false;
    cx.spawn(async (cx) => {
      const r = await this.panel.cli(["config", "get", "--json", ...this.panel.asArgs()]);
      this.loading = false;
      if (!r.ok) this.error = `settings: ${r.err}`;
      else {
        try { this.apply(JSON.parse(r.out)); this.error = null; } catch { this.error = "intercom config get: unreadable output"; }
      }
      try {
        if (this.again) this.load(cx);
        cx.notify();
      } catch { /* the view was reloaded meanwhile */ }
    });
  }

  // puts the server's values in the boxes, except a box with an unsaved edit
  apply(data) {
    this.data = data;
    for (const s of SETTINGS) {
      const box = this.boxes[s.key];
      const entry = data?.[s.key];
      if (!box || !entry) continue;
      const next = settingToLoad(entry, box.value(), this.loaded[s.key]);
      if (next !== null) box.set_value(next);
      if (next !== null || box.value() === entry.value) this.loaded[s.key] = entry.value;
    }
  }

  edited(key) {
    const box = this.boxes[key];
    return Boolean(box) && this.loaded[key] !== undefined && box.value() !== this.loaded[key];
  }

  save(key, cx) {
    const box = this.boxes[key];
    if (!box || this.busy.has(key)) return;
    const text = box.value();
    if (!text.trim()) { this.error = "the text is empty: use Reset to go back to the default"; cx.notify(); return; }
    this.busy.add(key);
    cx.spawn(async (cx) => {
      let dir = null;
      let r;
      try {
        // a private directory (mode 0700) holds the file: writeTextFile may replace a file with one of default mode
        const made = await exec("sh", ["-c", 'mktemp -d "${TMPDIR:-/tmp}/intercom-setting.XXXXXX"']);
        dir = made.stdout.trim().split("\n")[0];
        if (made.code !== 0 || !dir) throw new Error("cannot make a temporary directory");
        const file = `${dir}/value.txt`;
        await writeTextFile(file, text, null);
        r = await this.panel.cli(["config", "set", ...this.panel.asArgs(), "--file", file, "--", key]);
      } catch (e) {
        r = { ok: false, err: oneLine(e?.message ?? e, 300) };
      } finally {
        if (dir) { try { await exec("rm", ["-rf", dir]); } catch { /* a temp directory is left behind */ } }
      }
      this.busy.delete(key);
      this.finish(key, r, "saved", text, cx);
    });
    cx.notify();
  }

  reset(key, cx) {
    if (!this.boxes[key] || this.busy.has(key)) return;
    this.busy.add(key);
    cx.spawn(async (cx) => {
      const r = await this.panel.cli(["config", "reset", ...this.panel.asArgs(), "--", key]);
      this.busy.delete(key);
      this.finish(key, r, "reset", null, cx);
    });
    cx.notify();
  }

  // after a save (text: what was sent) or a reset (text null): the next load replaces the box with the server's value
  finish(key, r, what, text, cx) {
    if (r.ok) {
      this.error = null;
      this.note[key] = what;
      const box = this.boxes[key];
      // the box counts as loaded with what it now shows, unless the person typed on meanwhile
      if (box && (text === null || box.value() === text)) this.loaded[key] = box.value();
      this.load(cx);
    } else this.error = `${what === "saved" ? "save" : "reset"} failed: ${r.err}`;
    try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
  }

  render() {
    const t = theme();
    const button = (id, text, action, opts) => this.panel.button(id, text, action, opts);
    const frame = (el) => el.px(8).py(6).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground);
    return v_flex().gap(14).p(10)
      .when(Boolean(this.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.error)))
      .when(!this.data && this.loading, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Loading…")))
      .children(SETTINGS.map((s) => {
        const entry = this.data?.[s.key];
        const box = this.boxes[s.key];
        const busy = this.busy.has(s.key);
        const status = [settingStatus(entry), this.edited(s.key) ? "edited, not saved" : this.note[s.key] ?? ""].filter(Boolean).join(" · ");
        return v_flex().id(`setting-${s.key}`).gap(4)
          .child(div().text_size(12).font_semibold().child(s.label))
          .child(div().text_size(10.5).text_color(t.dim).child(s.help))
          .child(box ? frame(Textarea.new(box).h(s.rows * ROW_PX + 14)) : div().text_size(11).text_color(t.dim).child("(no text box)"))
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().truncate().text_size(11).text_color(t.dim).child(busy ? "saving…" : status))
            .when(Boolean(entry) && !entry.isDefault, (el) => el.child(button(`setting-reset-${s.key}`, "Reset", (cx) => this.reset(s.key, cx), { tip: "Go back to the default text" })))
            .child(button(`setting-save-${s.key}`, "Save", (cx) => this.save(s.key, cx), { primary: true, tip: "Save for the whole team" })));
      }));
  }
}
