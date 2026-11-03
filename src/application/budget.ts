import { DomainError } from "../codec/errors.js";
/** Bounded admission. Control operations use a separate reserve instead of queuing behind new work. */
export class AdmissionBudget {
  private held = 0;
  private controlHeld = 0;
  constructor(
    readonly maximum: number,
    readonly controlReserve = 4,
  ) {
    if (!Number.isSafeInteger(maximum) || maximum < 1)
      throw new Error("Invalid budget");
  }
  acquire(kind: "new_work" | "control" = "new_work"): () => void {
    if (kind === "control") {
      if (this.controlHeld >= this.controlReserve)
        throw new DomainError(
          "quota",
          "budget.control",
          "Control capacity is busy.",
        );
      this.controlHeld++;
    } else {
      if (this.held >= this.maximum)
        throw new DomainError("quota", "budget.admission", "Capacity is busy.");
      this.held++;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (kind === "control") this.controlHeld--;
      else this.held--;
    };
  }
  get usage() {
    return { held: this.held, controlHeld: this.controlHeld };
  }
}

/** Byte capacity is charged before an HTTP body is buffered, including unknown-length uploads. */
export class ByteAdmissionBudget {
  private held = 0;
  private controlHeld = 0;
  constructor(
    readonly maximum: number,
    readonly controlReserve: number,
  ) {}
  acquire(
    bytes: number,
    kind: "new_work" | "control" = "new_work",
  ): () => void {
    const used = kind === "control" ? this.controlHeld : this.held;
    const capacity = kind === "control" ? this.controlReserve : this.maximum;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > capacity - used)
      throw new DomainError(
        "quota",
        "budget.bytes",
        "Request body capacity is busy.",
      );
    if (kind === "control") this.controlHeld += bytes;
    else this.held += bytes;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (kind === "control") this.controlHeld -= bytes;
      else this.held -= bytes;
    };
  }
}
