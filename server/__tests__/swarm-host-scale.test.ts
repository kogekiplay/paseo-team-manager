import { test } from "node:test";
import { runScale } from "./helpers/swarm-scale.ts";

test("32 residents each claim and deliver a task", t => runScale(t, 32));
