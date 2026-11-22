/* Reproduce diagnostic_wire.txt with the production C formatter. */
#include <AcDiagnosticProtocol.h>

#include <assert.h>
#include <stdio.h>

int main(void)
{
  AcDiagnostic records[3] = {
    {.boot_id = 91, .reset_flags = 0x00fe0000, .event_seq = 4, .present = 1,
     .event_ms = 1000, .source = AC_DIAG_SOURCE_SUPERVISOR, .manual_reason = 12,
     .faults = 128, .no_response = 12, .ref_milli = {330000, 330000, 330000, 330000},
     .rpm_milli = {328607, 339208, -5300, 0}, .duty_milli = {991, 980, 1000, 1000},
     .current_valid = 15, .recovery_ready = 1},
    {.boot_id = 92, .reset_flags = 0x04000000, .event_seq = 0, .current_valid = 15},
    {.boot_id = UINT32_MAX, .reset_flags = UINT32_MAX, .event_seq = UINT32_MAX,
     .event_ms = UINT32_MAX, .present = 1, .source = AC_DIAG_SOURCE_INTERNAL,
     .manual_reason = UINT8_MAX, .faults = UINT32_MAX, .drivers = 15,
     .bad_feedback = 15, .no_response = 15,
     .ref_milli = {INT32_MIN, INT32_MAX, -330000, 330000},
     .rpm_milli = {INT32_MIN, INT32_MAX, -1, 0}, .duty_milli = {0, 1, 999, 1000},
     .live_drivers = 15, .current_valid = 7, .recovery_ready = 1}
  };
  for (unsigned index = 0; index < 3; ++index) {
    char wire[AC_DIAGNOSTIC_FRAME_BYTES];
    assert(AcDiagnostic_Format(wire, sizeof(wire), &records[index]) > 0U);
    fputs(wire, stdout);
  }
  return 0;
}
