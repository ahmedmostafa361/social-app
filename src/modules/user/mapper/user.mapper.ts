import type { HydratedDocument } from "mongoose";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { MediaService } from "../../../lib/media/media.service.js";
import type { IUser, PublicUser, PublicUserRow, UserJSON } from "../interface/user.interface.js";

@injectable()
export class UserMapper {
    constructor(@inject(TOKENS.utils.Media) private readonly media: MediaService) {}

    async toPublicUser(user: PublicUserRow): Promise<PublicUser> {
        return {
            _id: user._id,
            userName: user.userName,
            bio: user.bio ?? "",
            profilePicture: await this.media.fileUrl(user.profilePicture),
            isPrivate: user.settings?.isPrivate === true,
            followersCount: user.followersCount ?? 0,
            followingCount: user.followingCount ?? 0,
        };
    }

    toPublicUsers(users: PublicUserRow[]): Promise<PublicUser[]> {
        return Promise.all(users.map((user) => this.toPublicUser(user)));
    }

    async toUserJSON(user: HydratedDocument<IUser>): Promise<UserJSON> {
        const json = user.toJSON() as unknown as UserJSON;
        return { ...json, profilePicture: await this.media.fileUrl(user.profilePicture) };
    }
}
