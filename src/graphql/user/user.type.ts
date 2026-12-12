export const userTypeDefs = /* GraphQL */ `
    enum RelationshipStatus {
        NONE
        SELF
        FOLLOWING
        REQUESTED
    }

    enum FriendshipStatus {
        NONE
        REQUEST_SENT
        REQUEST_RECEIVED
        FRIENDS
        BLOCKED
    }

    type PublicUser {
        id: ID!
        userName: String!
        bio: String!
        "Signed URL, valid for at least 1 hour"
        profilePicture: String
        isPrivate: Boolean!
        followersCount: Int!
        followingCount: Int!
    }

    type Profile {
        id: ID!
        userName: String!
        bio: String!
        profilePicture: String
        isPrivate: Boolean!
        followersCount: Int!
        followingCount: Int!
        joinedAt: DateTime!
        relationship: RelationshipStatus!
        friendship: FriendshipStatus!
        followsYou: Boolean!
        canViewConnections: Boolean!
        "Same rules as Query.userPosts"
        posts(page: Int = 1, limit: Int = 20): PostPage!
    }

    type UserSettings {
        isPrivate: Boolean!
        emailNotifications: Boolean!
        pushNotifications: Boolean!
    }

    type Me {
        id: ID!
        userName: String!
        email: String!
        bio: String!
        profilePicture: String
        isVerified: Boolean!
        settings: UserSettings!
        followersCount: Int!
        followingCount: Int!
        pendingFollowRequests: Int!
        createdAt: DateTime!
    }

    extend type Query {
        "Requires auth"
        me: Me
        user(id: ID!): Profile
        userByUserName(userName: String!): Profile
    }
`;
