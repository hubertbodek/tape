import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";
const app = {url:"http://127.0.0.1:4652"};
const settings = {viewport:{width:1440,height:900},locale:"en-US"} as const;
export default {
  tests:"*.e2e.ts",
  output:"out",
  workers:2,
  retries:0,
  trace:"retain-on-failure",
  targets:[
    {name:"chromium",engine:web(settings),app},
    {name:"webkit",engine:web({...settings,browser:"webkit"}),app}
  ]
} satisfies E2EConfig;
