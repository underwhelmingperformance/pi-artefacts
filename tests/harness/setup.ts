import { afterAll } from "vitest";

import { isolateTests } from "./test-profile.ts";

afterAll(await isolateTests());
