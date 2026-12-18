import { createRoot } from "react-dom/client";
import "./theme.css";
import "./viewer.css";
import "./chat.css";
import "./canvas.css";
import "./components.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(<App />);
