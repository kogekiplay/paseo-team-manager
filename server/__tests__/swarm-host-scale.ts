import { test } from "node:test";
import { runScale } from "./helpers/swarm-scale.ts";

test("128 residents each claim and deliver a task", t => runScale(t, 128));
