import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Toaster } from "@/components/ui/toast";
import { Header } from "./Header.tsx";
import { queryClient, useDaemonStream } from "./queries.ts";
import { useRoute } from "./router.tsx";
import { Library } from "./views/Library.tsx";
import { RecordingPage } from "./views/Screenshot.tsx";
import { Settings } from "./views/Settings.tsx";
import { Setup } from "./views/Setup.tsx";

const DataToggle = import.meta.env.DEV ? (await import("./dev/DataToggle.tsx")).DataToggle : null;

function App() {
  const route = useRoute();
  useDaemonStream();
  switch (route.name) {
    case "library":
      return <Library connect={!!route.connect} titles={!!route.titles} />;
    case "recording":
      return <RecordingPage key={route.id} id={route.id} atMs={route.atMs} toMs={route.toMs} eventIndex={route.eventIndex} />;
    case "setup":
      return <Setup doctor={route.doctor} />;
    case "settings":
      return <Settings />;
    case "notFound":
      return (
        <>
          <title>Page not found · Tape</title>
          <Header />
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Page not found</EmptyTitle>
              <EmptyDescription>This address does not match a Tape page.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </>
      );
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <Toaster>
        <App />
        {DataToggle && <DataToggle />}
      </Toaster>
    </QueryClientProvider>
  </StrictMode>,
);
