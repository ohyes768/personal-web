package cn.duomi77.clipboardsync.messages

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

interface MessageRepository {
    val messages: StateFlow<List<InboxMessage>>

    /** Inserts unseen messages (deduplicated by id) and returns only the newly inserted items. */
    fun insertNew(items: List<InboxMessage>): List<InboxMessage>

    fun markRead(id: String, atMillis: Long = System.currentTimeMillis())

    fun markAllRead(atMillis: Long = System.currentTimeMillis())

    /** Deletes messages older than [cutoffMillis] and returns deleted row count. */
    fun purgeOlderThan(cutoffMillis: Long): Int

    fun getById(id: String): InboxMessage?

    fun reload()
}

/** Lightweight native SQLite repository keeping a 7-day rolling window of inbox messages. */
class SqliteMessageStore(context: Context) : MessageRepository {
    private val helper = DbHelper(context.applicationContext)
    private val lock = Any()
    private val _messages = MutableStateFlow<List<InboxMessage>>(emptyList())
    override val messages: StateFlow<List<InboxMessage>> = _messages.asStateFlow()

    init {
        reload()
    }

    override fun insertNew(items: List<InboxMessage>): List<InboxMessage> {
        if (items.isEmpty()) return emptyList()
        val inserted = mutableListOf<InboxMessage>()
        synchronized(lock) {
            val db = helper.writableDatabase
            db.beginTransaction()
            try {
                for (item in items) {
                    val values = ContentValues().apply {
                        put(COL_ID, item.id)
                        put(COL_CHANNEL, item.channel)
                        put(COL_PRIORITY, item.priority.wire)
                        put(COL_SENSITIVE, if (item.sensitive) 1 else 0)
                        put(COL_TITLE, item.title)
                        put(COL_SUMMARY, item.summary)
                        put(COL_BODY, item.body)
                        put(COL_SOURCE, item.source)
                        put(COL_CREATED_AT, item.createdAtMillis)
                        if (item.readAtMillis != null) put(COL_READ_AT, item.readAtMillis) else putNull(COL_READ_AT)
                    }
                    val rowId = db.insertWithOnConflict(TABLE, null, values, SQLiteDatabase.CONFLICT_IGNORE)
                    if (rowId != -1L) inserted += item
                }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            if (inserted.isNotEmpty()) {
                _messages.value = queryAllLocked(db)
            }
        }
        return inserted
    }

    override fun markRead(id: String, atMillis: Long) {
        synchronized(lock) {
            val db = helper.writableDatabase
            val values = ContentValues().apply { put(COL_READ_AT, atMillis) }
            val updated = db.update(TABLE, values, "$COL_ID = ? AND $COL_READ_AT IS NULL", arrayOf(id))
            if (updated > 0) {
                _messages.value = queryAllLocked(db)
            }
        }
    }

    override fun markAllRead(atMillis: Long) {
        synchronized(lock) {
            val db = helper.writableDatabase
            val values = ContentValues().apply { put(COL_READ_AT, atMillis) }
            val updated = db.update(TABLE, values, "$COL_READ_AT IS NULL", null)
            if (updated > 0) {
                _messages.value = queryAllLocked(db)
            }
        }
    }

    override fun purgeOlderThan(cutoffMillis: Long): Int {
        synchronized(lock) {
            val db = helper.writableDatabase
            val deleted = db.delete(TABLE, "$COL_CREATED_AT < ?", arrayOf(cutoffMillis.toString()))
            if (deleted > 0) {
                _messages.value = queryAllLocked(db)
            }
            return deleted
        }
    }

    override fun getById(id: String): InboxMessage? {
        _messages.value.firstOrNull { it.id == id }?.let { return it }
        synchronized(lock) {
            val db = helper.readableDatabase
            db.query(TABLE, ALL_COLUMNS, "$COL_ID = ?", arrayOf(id), null, null, null, "1").use { c ->
                return if (c.moveToFirst()) readRow(c) else null
            }
        }
    }

    override fun reload() {
        synchronized(lock) {
            _messages.value = queryAllLocked(helper.readableDatabase)
        }
    }

    private fun queryAllLocked(db: SQLiteDatabase): List<InboxMessage> {
        val list = mutableListOf<InboxMessage>()
        db.query(TABLE, ALL_COLUMNS, null, null, null, null, "$COL_CREATED_AT DESC, rowid DESC").use { c ->
            while (c.moveToNext()) list += readRow(c)
        }
        return list
    }

    private fun readRow(c: android.database.Cursor): InboxMessage = InboxMessage(
        id = c.getString(0),
        channel = c.getString(1),
        priority = MessagePriority.fromWire(c.getString(2)),
        sensitive = c.getInt(3) != 0,
        title = c.getString(4),
        summary = c.getString(5),
        body = c.getString(6),
        source = c.getString(7),
        createdAtMillis = c.getLong(8),
        readAtMillis = if (c.isNull(9)) null else c.getLong(9),
    )

    private class DbHelper(context: Context) : SQLiteOpenHelper(context, DB_NAME, null, DB_VERSION) {
        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE $TABLE (
                    $COL_ID TEXT PRIMARY KEY,
                    $COL_CHANNEL TEXT NOT NULL,
                    $COL_PRIORITY TEXT NOT NULL,
                    $COL_SENSITIVE INTEGER NOT NULL DEFAULT 0,
                    $COL_TITLE TEXT NOT NULL,
                    $COL_SUMMARY TEXT NOT NULL,
                    $COL_BODY TEXT NOT NULL,
                    $COL_SOURCE TEXT NOT NULL DEFAULT '',
                    $COL_CREATED_AT INTEGER NOT NULL,
                    $COL_READ_AT INTEGER
                )
                """.trimIndent(),
            )
            db.execSQL("CREATE INDEX idx_messages_created_at ON $TABLE ($COL_CREATED_AT DESC)")
            db.execSQL("CREATE INDEX idx_messages_channel_created_at ON $TABLE ($COL_CHANNEL, $COL_CREATED_AT DESC)")
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit
    }

    private companion object {
        const val DB_NAME = "xinjia_messages.db"
        const val DB_VERSION = 1
        const val TABLE = "messages"
        const val COL_ID = "id"
        const val COL_CHANNEL = "channel"
        const val COL_PRIORITY = "priority"
        const val COL_SENSITIVE = "sensitive"
        const val COL_TITLE = "title"
        const val COL_SUMMARY = "summary"
        const val COL_BODY = "body"
        const val COL_SOURCE = "source"
        const val COL_CREATED_AT = "created_at"
        const val COL_READ_AT = "read_at"
        val ALL_COLUMNS = arrayOf(
            COL_ID, COL_CHANNEL, COL_PRIORITY, COL_SENSITIVE, COL_TITLE,
            COL_SUMMARY, COL_BODY, COL_SOURCE, COL_CREATED_AT, COL_READ_AT,
        )
    }
}

/** Pure JVM in-memory repository for unit tests. */
class InMemoryMessageRepository(initial: List<InboxMessage> = emptyList()) : MessageRepository {
    private val map = LinkedHashMap<String, InboxMessage>()
    private val _messages = MutableStateFlow<List<InboxMessage>>(emptyList())
    override val messages: StateFlow<List<InboxMessage>> = _messages.asStateFlow()

    init {
        initial.forEach { map[it.id] = it }
        publish()
    }

    @Synchronized
    override fun insertNew(items: List<InboxMessage>): List<InboxMessage> {
        val inserted = mutableListOf<InboxMessage>()
        for (item in items) {
            if (!map.containsKey(item.id)) {
                map[item.id] = item
                inserted += item
            }
        }
        if (inserted.isNotEmpty()) publish()
        return inserted
    }

    @Synchronized
    override fun markRead(id: String, atMillis: Long) {
        val current = map[id] ?: return
        if (current.readAtMillis == null) {
            map[id] = current.copy(readAtMillis = atMillis)
            publish()
        }
    }

    @Synchronized
    override fun markAllRead(atMillis: Long) {
        var changed = false
        for ((k, v) in map) {
            if (v.readAtMillis == null) {
                map[k] = v.copy(readAtMillis = atMillis)
                changed = true
            }
        }
        if (changed) publish()
    }

    @Synchronized
    override fun purgeOlderThan(cutoffMillis: Long): Int {
        val toRemove = map.values.filter { it.createdAtMillis < cutoffMillis }.map { it.id }
        toRemove.forEach { map.remove(it) }
        if (toRemove.isNotEmpty()) publish()
        return toRemove.size
    }

    @Synchronized
    override fun getById(id: String): InboxMessage? = map[id]

    @Synchronized
    override fun reload() = publish()

    private fun publish() {
        _messages.value = map.values.sortedByDescending { it.createdAtMillis }
    }
}
