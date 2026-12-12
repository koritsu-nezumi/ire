import { reservationRepositoryContract } from "./contract.ts";
import { layerMemory } from "./InMemory.ts";

reservationRepositoryContract("in-memory", () => layerMemory);
