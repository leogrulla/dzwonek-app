// Pasek głośności: gruba szyna z wypełnieniem, ikona wycisza i przywraca, powyżej 100% wypełnienie zmienia kolor.
import { icon } from "./settings.js";

export function volumeControl(label, { get, set }) {
  const box = document.createElement("div");
  const mute = document.createElement("button");
  const slider = document.createElement("input");
  const output = document.createElement("output");
  let before = get() || 100;
  box.className = "volume";
  mute.type = "button";
  Object.assign(slider, { type: "range", min: 0, max: 200, step: 5 });
  slider.setAttribute("aria-label", label);

  const show = () => {
    const percent = get();
    slider.value = percent;
    slider.style.setProperty("--at", percent / 200);
    slider.setAttribute("aria-valuetext", `${percent}%`);
    output.textContent = percent;
    box.classList.toggle("boosted", percent > 100);
    mute.replaceChildren(icon(percent === 0 ? "volume-off" : percent < 60 ? "volume-low" : "volume"));
    mute.title = percent ? "Wycisz" : "Przywróć głośność";
    mute.setAttribute("aria-label", `${mute.title}: ${label}`);
  };
  const change = (percent) => { if (percent) before = percent; set(percent); show(); };

  slider.addEventListener("input", () => change(Number(slider.value)));
  // Dwuklik wraca do 100%.
  slider.addEventListener("dblclick", (event) => { event.stopPropagation(); change(100); });
  mute.addEventListener("click", () => change(get() ? 0 : before));
  box.append(mute, slider, output);
  show();
  return box;
}
