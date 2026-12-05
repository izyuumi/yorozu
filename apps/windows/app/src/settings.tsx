import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Settings } from "./screens/Settings";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Settings />
  </StrictMode>,
);
