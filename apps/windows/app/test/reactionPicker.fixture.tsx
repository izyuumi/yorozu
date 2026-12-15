import { createRoot } from "react-dom/client";
import { Message } from "../src/components/Message";
import { I18nProvider } from "../src/i18n";
import "../src/styles.css";
import "../src/components/chat.css";

createRoot(document.body).render(
  <I18nProvider locale="en">
    <ul>
      <Message convId="test-chat" canReact latest act={() => {}}
        item={{ kind: "agent", id: "test-message", text: "Hello", tools: [], mark: null, runFailed: false }} />
    </ul>
    <button>Next</button>
  </I18nProvider>,
);
