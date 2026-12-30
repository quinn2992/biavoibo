/* The "Talking with" chip on the conversation screen and the picker it
 * opens (mockup approved 12/11). Only the host has it on two phones. */
import { state } from "./state.js";
import { els, showScreen, t } from "./ui.js";
import { getAudience, setAudience, describe, trackAudience } from "./audience.js";
import { sendCtl } from "./daily.js";

const OPTIONS = [
  { id: "new", en: "Someone new", vi: "Người mới quen", subEn: "Polite: anh or chị", subVi: "Lịch sự: anh hoặc chị" },
  { id: "parent", en: "A parent or in-law", vi: "Ba mẹ / ba mẹ vợ, chồng", subEn: 'You are "con"; they are ba, má, bố, mẹ', subVi: "Bạn là con; họ là ba, má, bố, mẹ" },
  { id: "elder", en: "An older relative or elder", vi: "Họ hàng / người lớn tuổi", subEn: "cô, chú, bác, ông, bà", subVi: "cô, chú, bác, ông, bà" },
  { id: "partner", en: "My partner", vi: "Người yêu / vợ / chồng", subEn: "anh and em", subVi: "anh và em" },
  { id: "child", en: "A child", vi: "Trẻ con", subEn: "Your kids, nieces or nephews", subVi: "Con, cháu" },
];

function switches(a) {
  const g = (label, key, choices) => ({ label, key, choices });
  if (a.rel === "new") return [g(t("They are", "Họ là"), "gender", [["unsure", t("Not sure", "Không rõ")], ["m", t("A man", "Nam")], ["f", t("A woman", "Nữ")]])];
  if (a.rel === "parent") return [g(t("They are my", "Họ là"), "gender", [["m", t("Dad / father-in-law", "Ba / ba vợ, chồng")], ["f", t("Mom / mother-in-law", "Má / má vợ, chồng")]])];
  if (a.rel === "elder")
    return [
      g(t("Their age", "Tuổi"), "age", [["parents", t("My parents'", "Cỡ ba mẹ")], ["older", t("Older", "Lớn hơn")], ["grand", t("Grandparent", "Cỡ ông bà")]]),
      g(t("They are", "Họ là"), "gender", [["m", t("A man", "Nam")], ["f", t("A woman", "Nữ")]]),
    ];
  if (a.rel === "partner") return [g(t("I call myself", "Tôi xưng"), "self", [["anh", "anh"], ["em", "em"]])];
  return [g(t("I'm their", "Tôi là"), "role", [["dad", t("Dad", "Ba")], ["mom", t("Mom", "Mẹ")], ["uncle", t("Uncle", "Chú")], ["aunt", t("Aunt", "Cô")]])];
}

function chipLabel(a) {
  const o = OPTIONS.find((x) => x.id === a.rel) || OPTIONS[0];
  return `${t(o.en, o.vi)} · ${a.region === "north" ? t("Northern", "Miền Bắc") : t("Southern", "Miền Nam")}`;
}

function button(text, on, onClick, cls) {
  const b = document.createElement("button");
  b.type = "button";
  if (cls) b.className = cls + (on ? " on" : "");
  else if (on) b.className = "on";
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}

function render() {
  const a = getAudience();
  els.audOptions.replaceChildren(
    ...OPTIONS.map((o) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "aud-opt" + (a.rel === o.id ? " on" : "");
      const text = document.createElement("span");
      text.textContent = t(o.en, o.vi);
      const sub = document.createElement("small");
      sub.textContent = t(o.subEn, o.subVi);
      text.append(sub);
      b.append(text, document.createElement("i"));
      b.addEventListener("click", () => change({ rel: o.id }));
      return b;
    }),
  );
  els.audSwitches.replaceChildren(
    ...switches(a).map((sw) => {
      const row = document.createElement("div");
      row.className = "aud-row";
      const label = document.createElement("span");
      label.textContent = sw.label;
      const pills = document.createElement("div");
      pills.className = "aud-pills";
      for (const [v, text] of sw.choices) pills.append(button(text, a[sw.key] === v || (sw.key === "gender" && a.rel !== "new" && a.gender === "unsure" && v === "m"), () => change({ [sw.key]: v })));
      row.append(label, pills);
      return row;
    }),
  );
  for (const b of els.audRegion.querySelectorAll("button")) b.classList.toggle("on", (a.region || "south") === b.dataset.v);
  if (document.activeElement !== els.audNote) els.audNote.value = a.note || "";
  const d = describe(a);
  els.audExample.textContent = d.example;
  els.audHint.textContent =
    d.them && d.me
      ? t(`You are ${d.me}; they are ${d.them}.`, `Bạn xưng ${d.me}; họ là ${d.them}.`)
      : d.them
        ? t(`Calls them ${d.them}.`, `Gọi họ là ${d.them}.`)
        : t("Uses bạn, which works for anyone. Pick man or woman for anh or chị.", "Dùng bạn, hợp với mọi người. Chọn nam hoặc nữ để dùng anh hoặc chị.");
  els.audLabel.textContent = chipLabel(a);
}

function change(patch) {
  const a = setAudience(patch);
  render();
  if (state.twoPhone && state.role === "host") sendCtl({ evt: "audience", a });
}

export function initAudienceUI() {
  render();
  els.audChip.addEventListener("click", () => {
    render();
    showScreen("audience");
  });
  els.audRegion.addEventListener("click", (e) => {
    const v = e.target.closest("button")?.dataset.v;
    if (v) change({ region: v });
  });
  els.audNote.addEventListener("input", () => change({ note: els.audNote.value }));
  els.audDone.addEventListener("click", () => {
    trackAudience(getAudience());
    showScreen("session");
  });
}

// the chip label follows the EN/VI switch
export function refreshAudienceLabel() {
  els.audLabel.textContent = chipLabel(getAudience());
}
