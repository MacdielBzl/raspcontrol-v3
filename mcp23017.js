/** Write one MCP23017 output while preserving every other latch and direction bit. */
export function writeMcpPin(bus, address, pin, physicalLevel, registers) {
  if (!Number.isInteger(pin) || pin < 0 || pin > 15) return false;
  try {
    const isB = pin >= 8;
    const bit = 1 << (isB ? pin - 8 : pin);
    const olat = isB ? registers.olatB : registers.olatA;
    const iodir = isB ? registers.iodirB : registers.iodirA;
    const latch = bus.readByteSync(address, olat);
    const direction = bus.readByteSync(address, iodir);
    if (!Number.isInteger(latch) || latch < 0 || latch > 0xff ||
        !Number.isInteger(direction) || direction < 0 || direction > 0xff) return false;
    const nextLatch = physicalLevel ? latch | bit : latch & ~bit;
    if (direction & bit) {
      bus.writeByteSync(address, olat, nextLatch);
      bus.writeByteSync(address, iodir, direction & ~bit);
    } else {
      bus.writeByteSync(address, olat, nextLatch);
    }
    return true;
  } catch {
    return false;
  }
}
