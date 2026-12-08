// Runs first when a page imports kit.js: Kuriko's theme for Tailwind, and Kuriko's font. Tailwind
// (imported next) compiles every <style type="text/tailwindcss"> on the page, this one included.
declare const __KURIKO_KIT_THEME__: string;

// ./_kuriko/fonts/, beside the kit's ui/ folder: worked out from this module's own address, so it's
// right from any page, and from whichever chunk the build puts this in.
const FONTS = new URL("fonts/fonts.css", import.meta.url.slice(0, import.meta.url.lastIndexOf("/ui/") + 1)).href;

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
