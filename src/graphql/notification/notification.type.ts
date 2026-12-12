export const notificationTypeDefs = /* GraphQL */ `
    enum NotificationType {
        FOLLOW
        FOLLOW_REQUEST
        FOLLOW_ACCEPTED
        FRIEND_REQUEST
        FRIEND_ACCEPTED
        COMMENT
        REPLY
        NEW_LOGIN
    }

    enum NotificationTargetType {
        USER
        POST
        COMMENT
        SESSION
    }

    type Notification {
        id: ID!
        type: NotificationType!
        isSeen: Boolean!
        createdAt: DateTime!
        "null for system notifications, or when the sender is no longer active"
        sender: PublicUser
        targetType: NotificationTargetType!
        targetId: ID!
        postId: ID
    }

    type NotificationCursorPage {
        items: [Notification!]!
        nextCursor: String
        hasNextPage: Boolean!
    }

    type MarkSeenResult {
        id: ID!
        isSeen: Boolean!
    }

    extend type Query {
        "Requires auth. Cursor-based, newest first"
        notifications(cursor: String, limit: Int = 20): NotificationCursorPage
        "Requires auth"
        unseenNotificationsCount: Int
    }

    extend type Mutation {
        "Requires auth"
        markNotificationSeen(id: ID!): MarkSeenResult!
        "Requires auth. Returns how many notifications were marked"
        markAllNotificationsSeen: Int!
        "Requires auth"
        deleteNotification(id: ID!): Boolean!
    }
`;
