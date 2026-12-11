1. **数据传输对象类**（DTO/VO/Entity/PO/DO/BO）
   - 命名特征：类名以 DTO、VO、Entity、PO、DO、BO 结尾
   - 内容特征：仅包含 getter/setter、简单字段定义、无业务方法

2. **Mapper接口类**（MyBatis Mapper）
   - 命名特征：类名以 Mapper 结尾，且是 interface
   - 内容特征：仅定义数据库操作方法签名，无实现逻辑

3. **常量类**（Constants/Constant）
   - 命名特征：类名以 Constants、Constant 结尾
   - 内容特征：仅包含 static final 常量定义

4. **枚举类**（Enum）
   - 命名特征：使用 enum 关键字定义
   - 内容特征：仅包含枚举值定义，无复杂逻辑

5. **接口定义类**（纯接口）
   - 内容特征：仅定义方法签名，无默认实现，无业务逻辑
