// Runs first when a page imports kit.js: Kuriko's theme for Tailwind, and Kuriko's font. Tailwind
// (imported next) compiles every <style type="text/tailwindcss"> on the page, this one included.
declare const __KURIKO_KIT_THEME__: string;

const FONTS = "https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap";

if (!document.querySelector("style[data-kuriko-kit]")) {
  const style = document.createElement("style");
  style.type = "text/tailwindcss";
  style.dataset.kurikoKit = "";
  style.textContent = __KURIKO_KIT_THEME__;
  document.head.prepend(style);
  const font = document.createElement("link");
  font.rel = "stylesheet";
  font.href = FONTS;
  document.head.append(font);
}
