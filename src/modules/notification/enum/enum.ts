export enum NotificationType {
    FOLLOW = "FOLLOW",
    FOLLOW_REQUEST = "FOLLOW_REQUEST",
    FOLLOW_ACCEPTED = "FOLLOW_ACCEPTED",
    FRIEND_REQUEST = "FRIEND_REQUEST",
    FRIEND_ACCEPTED = "FRIEND_ACCEPTED",
    COMMENT = "COMMENT",
    REPLY = "REPLY",
    NEW_LOGIN = "NEW_LOGIN",
}

export enum NotificationTargetType {
    USER = "USER",
    POST = "POST",
    COMMENT = "COMMENT",
    SESSION = "SESSION",
}

export const UPSERT_TYPES: readonly NotificationType[] = [
    NotificationType.FOLLOW,
    NotificationType.FOLLOW_REQUEST,
    NotificationType.FRIEND_REQUEST,
];
