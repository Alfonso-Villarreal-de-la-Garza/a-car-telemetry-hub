/* Reproduce imu_wire.txt with the production C formatter. */
#include <AcImuProtocol.h>
#include <assert.h>
#include <stdio.h>

int main(void)
{
  AcImuFrame frames[] = {
    {.boot_id=91, .origin_seq=1, .seq=10, .time_ms=1000, .age_ms=15,
     .flags=31, .calibration=2, .yaw_mdeg=90000, .rate_mdps=12500},
    {.boot_id=91, .origin_seq=1, .seq=11, .time_ms=1010,
     .flags=31, .calibration=2, .yaw_mdeg=-90000, .rate_mdps=-12500},
    {0},
    {.boot_id=91, .origin_seq=2, .seq=12, .time_ms=1020, .flags=7, .calibration=1},
    {.boot_id=91, .origin_seq=2, .seq=13, .time_ms=1030, .flags=11, .calibration=2, .fault=2},
    {.boot_id=UINT32_MAX, .origin_seq=UINT32_MAX, .seq=UINT32_MAX, .time_ms=UINT32_MAX,
     .age_ms=30, .flags=31, .calibration=2, .yaw_mdeg=-180000, .rate_mdps=-500000},
    {.boot_id=91, .origin_seq=3, .seq=14, .time_ms=1040, .flags=31, .calibration=2,
     .yaw_mdeg=180000, .rate_mdps=500000},
    {.boot_id=91, .origin_seq=3, .seq=15, .time_ms=1040, .age_ms=UINT32_MAX,
     .flags=15, .calibration=2}
  };
  for (size_t index=0; index < sizeof(frames)/sizeof(frames[0]); ++index) {
    char wire[AC_IMU_FRAME_BYTES];
    assert(AcImu_Format(wire, sizeof(wire), &frames[index]) > 0);
    fputs(wire, stdout);
  }
  return 0;
}
