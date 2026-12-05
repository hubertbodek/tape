import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./app.css";
import { Header } from "./Header.tsx";
import { useRoute } from "./router.tsx";
import { ToastProvider } from "./toast.tsx";
import { Library } from "./views/Library.tsx";
import { Recording } from "./views/Recording.tsx";

function App() {
  const route = useRoute();
  switch (route.name) {
    case "library":
      return <Library connect={!!route.connect} />;
    case "recording":
      return <Recording key={route.id} id={route.id} />;
    case "notFound":
      return (
        <>
          <Header />
          <div className="empty">Page not found.</div>
        </>
      );
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ToastProvider>
      <App />
    </ToastProvider>
  </StrictMode>,
);
