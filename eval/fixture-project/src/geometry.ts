export function geometryDetails(width: number, height: number) {
  return { area: width * height, perimeter: 2 * (width + height) };
}

export function geometry(width: number, height: number) {
  return geometryDetails(width, height);
}
