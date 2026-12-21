import { Type } from "typebox";

/** Schemas shared by several modules. */
export const Uuid = Type.String({ format: "uuid" });

export const LatLng = Type.Object({
  lat: Type.Number({ minimum: -90, maximum: 90 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
});
