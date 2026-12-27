const REWARD = 50;

export function createParcel(from, to) {
  return { from, to, delivered: false };
}

export function deliver(parcel, station) {
  if (parcel.delivered || parcel.to !== station) return { parcel, reward: 0 };
  return { parcel: { ...parcel, delivered: true }, reward: REWARD };
}
