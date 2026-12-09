import * as implementation from "./src/geometry.ts";
import * as api from "./public/geometry.js";

type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Check<T extends true> = T;
export type LegacyImplementation = Check<Exact<typeof implementation.geometry, (width: number, height: number) => number>>;
export type LegacyDeclaration = Check<Exact<typeof api.geometry, (width: number, height: number) => number>>;
export type DetailsImplementation = Check<Exact<ReturnType<typeof implementation.geometryDetails>, { area: number; perimeter: number }>>;
