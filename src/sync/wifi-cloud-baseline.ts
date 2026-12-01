/**
 * Returns whether matching-size local and device files can use the existing
 * Cloud copy as a first Wi-Fi sync baseline. Callers must separately confirm
 * Cloud ownership and verify the local checksum before reusing the copy.
 */
export function canReuseCloudCopyOnWifi(input: {
  cloudUpdateTime: number;
  deviceModifiedAt: string | undefined;
  deviceSize: number;
  localSize: number;
  now: number;
}): boolean {
  const { cloudUpdateTime, deviceModifiedAt, deviceSize, localSize, now } =
    input;

  if (
    !Number.isSafeInteger(deviceSize) ||
    !Number.isSafeInteger(localSize) ||
    deviceSize <= 0 ||
    localSize <= 0 ||
    deviceSize !== localSize
  ) {
    return false;
  }

  return isDeviceOlderThanCloud({ cloudUpdateTime, deviceModifiedAt, now });
}

export function isDeviceOlderThanCloud(input: {
  cloudUpdateTime: number;
  deviceModifiedAt: string | undefined;
  now: number;
}): boolean {
  const { cloudUpdateTime, deviceModifiedAt, now } = input;
  if (
    !Number.isFinite(cloudUpdateTime) ||
    !Number.isFinite(now) ||
    cloudUpdateTime <= 0 ||
    now <= 0 ||
    cloudUpdateTime > now
  ) {
    return false;
  }
  const deviceTime = parseDeviceLocalTime(deviceModifiedAt);
  return deviceTime !== undefined && deviceTime < cloudUpdateTime;
}

function parseDeviceLocalTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;

  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    value,
  );
  if (!match) return undefined;

  const [, yearText, monthText, dayText, hourText, minuteText, secondText] =
    match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = secondText === undefined ? 0 : Number(secondText);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined;
  }

  const parsed = new Date(year, month - 1, day, hour, minute, second, 0);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day ||
    parsed.getHours() !== hour ||
    parsed.getMinutes() !== minute ||
    parsed.getSeconds() !== second
  ) {
    // This also rejects local wall times that fall inside a DST spring gap.
    return undefined;
  }

  if (isAmbiguousLocalTime(parsed)) {
    return undefined;
  }

  // The tablet reports minute or second precision, so treat its value as the
  // end of that reporting interval when deciding whether Cloud is newer.
  return parsed.getTime() + (secondText === undefined ? 60_000 : 1_000) - 1;
}

function isAmbiguousLocalTime(parsed: Date): boolean {
  const time = parsed.getTime();
  const offset = parsed.getTimezoneOffset();
  // Test whether either adjacent day's offset also represents this wall time.
  return [-86_400_000, 86_400_000].some((day) => {
    const adjacentOffset = new Date(time + day).getTimezoneOffset();
    const alternateTime = time + (adjacentOffset - offset) * 60_000;
    return (
      adjacentOffset !== offset &&
      new Date(alternateTime).getTimezoneOffset() === adjacentOffset
    );
  });
}
