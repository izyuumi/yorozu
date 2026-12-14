import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "./i18n";
import { Settings } from "./screens/Settings";
import { installDesktopZoomShortcut } from "./zoomShortcut";
import "./styles.css";

installDesktopZoomShortcut();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <Settings />
    </I18nProvider>
  </StrictMode>,
);
