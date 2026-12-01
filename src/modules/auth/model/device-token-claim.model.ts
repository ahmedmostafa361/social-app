import { model, Schema } from "mongoose";

export interface IDeviceTokenClaim {
    _id: string;
    claimedAt: Date;
}

const deviceTokenClaimSchema = new Schema<IDeviceTokenClaim>(
    {
        _id: { type: String, required: true },
        claimedAt: { type: Date, required: true, index: { expires: 24 * 60 * 60 } },
    },
    { versionKey: false }
);

export const DeviceTokenClaim = model<IDeviceTokenClaim>("DeviceTokenClaim", deviceTokenClaimSchema);
