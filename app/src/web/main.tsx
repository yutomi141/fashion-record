import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

// iOS の Safari は、touchstart の受け口が無いと :active（押したときの沈み込み）を出さない
document.addEventListener("touchstart", () => undefined, { passive: true });

const root = document.getElementById("root");
if (!root) throw new Error("#root が無い");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
