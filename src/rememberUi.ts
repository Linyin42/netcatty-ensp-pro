/**
 * Stable renderer-side "remember this device" checkbox.
 *
 * Netcatty's plugin quick pick only accepts item IDs that the plugin declared,
 * so the checkbox cannot append a flag to the response. Instead the checkbox is
 * rendered into the dialog title row by this small inline script and reports
 * its state through the plugin command API. The plugin keeps the state for the
 * currently open picker.
 */

export const REMEMBER_UI_START = "<!-- netcatty-ensp-pro:remember-ui:start -->";
export const REMEMBER_UI_END = "<!-- netcatty-ensp-pro:remember-ui:end -->";

export const REMEMBER_UI_SCRIPT = `(function () {
  "use strict";
  if (window.__enspProRememberUiInstalled) return;
  window.__enspProRememberUiInstalled = true;

  var COMMAND = "com.linyin.ensp-pro.remember";
  var TITLE_PREFIX = "\u9009\u62e9 eNSP Pro \u8bbe\u5907";
  var observer = null;
  var scheduled = false;
  var currentTitle = null;
  var userChoice = undefined;

  function setState(checked) {
    try {
      document.documentElement.dataset.enspRemember = checked ? "1" : "0";
    } catch (error) {
      /* ignore */
    }
  }

  function notify(checked) {
    setState(checked);
    try {
      var api = window.netcatty;
      if (!api || typeof api.executePluginCommand !== "function") return;
      var pending = api.executePluginCommand(COMMAND, { remember: checked === true });
      if (pending && typeof pending.catch === "function") pending.catch(function () {});
    } catch (error) {
      /* ignore */
    }
  }

  function findTitle() {
    var paragraphs = document.querySelectorAll("p");
    for (var i = 0; i < paragraphs.length; i += 1) {
      var text = (paragraphs[i].textContent || "").trim();
      if (text.indexOf(TITLE_PREFIX) === 0) return paragraphs[i];
    }
    return null;
  }

  function findRememberItem() {
    return document.querySelector('input[name="plugin-host-choice"][value="__remember__"]');
  }

  function removeLegacyCheckbox() {
    // 0.1.6 injected a checkbox into the minified App bundle. That version
    // appended "|remember" to the response, which the host rejects. Remove it
    // so only the command-backed checkbox below remains.
    var legacy = document.querySelectorAll("input[data-plugin-remember]");
    for (var i = 0; i < legacy.length; i += 1) {
      legacy[i].checked = false;
      var label = legacy[i].closest ? legacy[i].closest("label") : null;
      if (label) label.remove();
      else legacy[i].remove();
    }
  }

  function reconcile() {
    scheduled = false;
    var title = findTitle();
    if (!title) {
      currentTitle = null;
      userChoice = undefined;
      return;
    }
    if (title !== currentTitle) {
      currentTitle = title;
      userChoice = undefined;
    }
    var row = title.parentElement;
    if (!row) return;

    removeLegacyCheckbox();

    var item = findRememberItem();
    if (item && item.closest) {
      var itemLabel = item.closest("label");
      if (itemLabel) itemLabel.style.display = "none";
    }

    if (row.querySelector("input[data-ensp-remember-checkbox]")) return;

    var label = document.createElement("label");
    label.setAttribute("data-ensp-remember-label", "1");
    label.style.cssText = "display:flex;align-items:center;gap:6px;flex:0 0 auto;font-size:12px;color:inherit;white-space:nowrap;cursor:pointer;";

    var box = document.createElement("input");
    box.type = "checkbox";
    box.setAttribute("data-ensp-remember-checkbox", "1");
    box.style.cssText = "margin:0;cursor:pointer;";
    box.checked = false;

    var initial = false;
    if (item && item.closest) {
      var sourceLabel = item.closest("label");
      initial = sourceLabel ? (sourceLabel.textContent || "").indexOf("\u2611") >= 0 : false;
    } else {
      initial = (title.textContent || "").indexOf("\u5df2\u52fe\u9009") >= 0;
    }
    if (userChoice !== undefined) initial = userChoice;
    box.checked = initial;
    setState(initial);

    box.addEventListener("change", function () {
      userChoice = box.checked;
      notify(box.checked);
    });

    label.appendChild(box);
    label.appendChild(document.createTextNode("\u8bb0\u4f4f\u8bbe\u5907"));
    row.appendChild(label);
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    // setTimeout is intentional: requestAnimationFrame is paused while the
    // window is in the background, which can leave the checkbox unrendered.
    window.setTimeout(reconcile, 0);
  }

  function start() {
    if (observer) return;
    observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    schedule();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();`;
