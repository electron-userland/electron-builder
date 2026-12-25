/** The ELF machine (`e_machine`) of the executables of each `process.arch`. */
export const ELF_MACHINES: Partial<Record<string, number>> = { x64: 62, arm64: 183, ia32: 3, arm: 40 }

/** How many bytes of a file {@link elfMachine} reads. */
export const ELF_HEADER_SIZE = 20

/** `e_machine` of an ELF header, read in the byte order of its `EI_DATA`, or `null` when `header` is not one. */
export function elfMachine(header: Buffer): number | null {
  // EI_DATA: 1 for little-endian header fields, 2 for big-endian ones
  const byteOrder = header.readUInt8(5)
  if (header.readUInt32BE(0) !== 0x7f454c46 || (byteOrder !== 1 && byteOrder !== 2)) {
    return null
  }
  return byteOrder === 2 ? header.readUInt16BE(18) : header.readUInt16LE(18)
}
